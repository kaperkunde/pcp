import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import type { SendInit, SendOptions } from "../openapi/transport"
import { createSecret, updateSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  addVoiceProvider,
  changeVoiceProvider,
  requireVoiceProvider,
} from "./config"
import { MAX_ORQ_MODELS_BYTES } from "./limits"
import { orqOrigin } from "./providers"
import { voiceTarget } from "./target"
import { speechEndpointFixture } from "./test-speech"

type Sent = { url: URL; init: SendInit; options: SendOptions }
let sent: Sent[] = []
let catalog: () => Response
let workspace: () => Response

vi.mock("../openapi/transport", async (original) => ({
  ...(await original<object>()),
  send: async (url: string, init: SendInit, options: SendOptions = {}) => {
    const to = new URL(url)
    sent.push({ url: to, init, options })
    return to.pathname === "/v2/models" ? workspace() : catalog()
  },
}))

const { orqModels } = await import("./orq-models")
const { listVoices } = await import("./voices")

const KEY = "orq-voice-abcdefghijklmnop"
const characters = (cost: number) => ({
  input: { cost, currency: "USD", per: 1_000_000, unit: "characters" },
})
const model = (id: string, over: object = {}) => ({
  id,
  name: id.split("/").at(-1),
  provider: { id: id.split("/")[0] },
  endpoints: ["audio"],
  modalities: { input: ["text"], output: ["audio"] },
  offering_of: id,
  pricing: characters(50),
  ...over,
})
const offers = (...data: unknown[]) => {
  catalog = () => Response.json({ object: "list", data, has_more: false })
}
const turnedOn = (...ids: string[]) => {
  workspace = () =>
    Response.json(
      ids.map((refId) => ({ refId, model_type: "tts", enabled: true })),
    )
}

let cleanup: () => Promise<void>
let ctx: VaultContext
let secretId: string
let id: string

beforeEach(async () => {
  sent = []
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  secretId = (await createSecret(ctx, { name: "Orq", value: KEY })).id
  ;({ id } = await addVoiceProvider(
    ctx,
    { kind: "orq", addedBy: "owner" },
    async () => secretId,
  ))
  offers(model("elevenlabs/eleven_flash_v2_5"))
  turnedOn()
})

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

const list = async () => (await orqModels(ctx, { provider: id })).models!

describe("Orq's models", () => {
  it("are its speech models, those turned on first, asked with the key only where it takes one", async () => {
    offers(
      model("elevenlabs/eleven_v3"),
      model("elevenlabs/eleven_v4_turbo", {
        name: "Eleven v4 Turbo",
        pricing: characters(40),
      }),
      model("mistral/voxtral-mini-tts-3"),
    )
    workspace = () =>
      Response.json([
        { refId: "mistral/voxtral-mini-tts-3", enabled: true },
        { refId: "elevenlabs/eleven_v3", enabled: false },
        { refId: 4 },
      ])

    expect(await orqModels(ctx, { provider: id })).toEqual({
      problem: null,
      models: [
        expect.objectContaining({
          id: "mistral/voxtral-mini-tts-3",
          provider: "Mistral",
          emotionTags: false,
          on: true,
        }),
        {
          id: "elevenlabs/eleven_v4_turbo",
          name: "Eleven v4 Turbo",
          provider: "ElevenLabs",
          price: "$40 per million characters",
          emotionTags: true,
          on: false,
        },
        expect.objectContaining({
          id: "elevenlabs/eleven_v3",
          emotionTags: true,
          on: false,
        }),
      ],
    })
    expect(sent).toHaveLength(2)
    for (const { url, init, options } of sent) {
      expect(url.origin).toBe("https://api.orq.ai")
      expect(options).toEqual({ publicOnly: true })
      expect(init.headers).toEqual(
        url.pathname === "/v2/models"
          ? { Authorization: `Bearer ${KEY}` }
          : undefined,
      )
    }
  })

  it("leave out what does not speak, OpenAI's, and what does not read", async () => {
    offers(
      model("elevenlabs/scribe_v2", { modalities: { output: ["text"] } }),
      model("xai/grok-voice", { endpoints: ["realtime"] }),
      model("openai/gpt-4o-mini-tts"),
      model("azure/speech", { offering_of: "openai/tts-1" }),
      model("bad/\u202Emodel"),
      model(`long/${"x".repeat(200)}`),
      { id: "half" },
      null,
      model("groq/canopylabs/orpheus", { pricing: "free", name: "a\nb" }),
    )
    expect(await list()).toEqual([
      expect.objectContaining({
        id: "groq/canopylabs/orpheus",
        name: "groq/canopylabs/orpheus",
        price: null,
      }),
    ])
  })

  it("cost what they cost now, also once a later price starts", async () => {
    const tokens = (cost: number) => ({
      cost,
      currency: "EUR",
      per: 1_000_000,
      unit: "tokens",
    })
    offers(
      model("google-ai/tts", {
        pricing: {
          input: tokens(0.5),
          output: tokens(9),
          variants: [
            { input: tokens(7), when: 'tier == "batch"' },
            {
              input: tokens(1),
              output: tokens(18),
              when: "request_unix >= 1798761600",
            },
          ],
        },
      }),
    )
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 31) })
    expect((await list())[0]!.price).toBe("€0.50 in, €9 out per million tokens")
    vi.setSystemTime(Date.UTC(2027, 0, 1))
    expect((await list())[0]!.price).toBe("€1 in, €18 out per million tokens")
  })

  it("are asked once in a while, and again for a new key", async () => {
    await Promise.all([list(), list()])
    expect(sent).toHaveLength(2)
    await updateSecret(ctx, secretId, { value: `${KEY}-new` })
    await list()
    expect(sent).toHaveLength(4)
  })

  it.each<[string, () => void, RegExp]>([
    [
      "refuses the key",
      () => {
        workspace = () => Response.json({ message: KEY }, { status: 401 })
      },
      /refused the key/,
    ],
    [
      "is not reached",
      () => {
        catalog = () => {
          throw new Error(`socket ${KEY}`)
        }
      },
      /could not be reached/,
    ],
    [
      "answers too much",
      () => {
        workspace = () => new Response(Buffer.alloc(MAX_ORQ_MODELS_BYTES + 1))
      },
      /too long/,
    ],
    [
      "names too many",
      () => offers(...Array.from({ length: 10_001 }, () => 0)),
      /could not be read/,
    ],
    ["names none that speak", () => offers(), /no speech model/],
  ])("are not there, in PCP's words, when it %s", async (_, set, why) => {
    set()
    const { models, problem } = await orqModels(ctx, { provider: id })
    expect(models).toBeNull()
    expect(problem).toMatch(/^Orq's list of models could not be loaded/)
    expect(problem).toMatch(why)
    expect(problem).not.toContain(KEY)
  })
})

describe("the model chosen of Orq's", () => {
  const choose = async (defaultModel: string, defaultVoice = "") => {
    await changeVoiceProvider(ctx, id, {
      name: "Orq",
      defaultModel,
      defaultVoice,
      voices: [],
    })
    const target = await voiceTarget(ctx, await requireVoiceProvider(ctx, id))
    const scope = { ctx, publicUrl: "https://alice.pcp.gg" }
    return {
      tags: target.models.find((one) => one.id === defaultModel)!.emotion_tags,
      voice: target.defaultVoice,
      oldApp: target.oldAppVoice,
      voices: (await listVoices(scope, id)).voices.length,
    }
  }

  it("tells the phone whether it acts out tone tags", async () => {
    for (const [name, tags] of [
      ["elevenlabs/eleven_v3", true],
      ["elevenlabs/eleven_v4", true],
      ["elevenlabs/eleven_v4_turbo", true],
      ["elevenlabs/eleven_flash_v2_5", false],
      ["elevenlabs/eleven_v40", false],
      ["google-ai/gemini-3.8-flash-tts", false],
    ] as const) {
      expect((await choose(name)).tags, name).toBe(tags)
    }
  })

  it("speaks with ElevenLabs' voices only when it is theirs", async () => {
    expect(await choose("elevenlabs/eleven_v4")).toMatchObject({
      voice: null,
      oldApp: "sarah",
      voices: 20,
    })
    expect(await choose("mine@elevenlabs/own")).toMatchObject({
      voice: null,
      oldApp: "sarah",
    })
    expect(await choose("google-ai/gemini-3.8-flash-tts")).toMatchObject({
      voice: null,
      oldApp: null,
      voices: 0,
    })
    expect(
      await choose("google-ai/gemini-3.8-flash-tts", "Kore"),
    ).toMatchObject({ voice: "Kore", voices: 1 })
  })
})

describe("an API endpoint at Orq's address", () => {
  const at = async (baseUrl: string, defaultModel = "elevenlabs/eleven_v3") => {
    const endpoint = await speechEndpointFixture(ctx, { baseUrl, key: KEY })
    const provider = await addVoiceProvider(
      ctx,
      {
        kind: "endpoint",
        endpointId: endpoint.id,
        baseUrl,
        defaultModel,
        addedBy: "owner",
      },
      async () => endpoint.secretId,
    )
    return { endpoint: endpoint.id, provider }
  }

  it("has Orq's lists, asked with its own key where that goes already", async () => {
    const { endpoint, provider } = await at("https://my.orq.ai/v3/router")

    for (const of of [{ endpoint }, { provider: provider.id }]) {
      sent = []
      expect((await orqModels(ctx, of)).models).toHaveLength(1)
      expect(sent.map(({ url }) => url.origin)).toEqual([
        "https://my.orq.ai",
        "https://my.orq.ai",
      ])
      expect(
        sent.find(({ url }) => url.pathname === "/v2/models")!.init.headers,
      ).toEqual({ Authorization: `Bearer ${KEY}` })
    }

    const target = await voiceTarget(ctx, provider)
    expect(target).toMatchObject({
      defaultModel: "elevenlabs/eleven_v3",
      defaultVoice: null,
      oldAppVoice: "sarah",
      problem: null,
    })
    expect(target.models.at(-1)).toMatchObject({ emotion_tags: true })
    expect(
      (await listVoices({ ctx, publicUrl: "https://a.pcp.gg" }, provider.id))
        .voices,
    ).toHaveLength(20)
  })

  it("is one only at Orq's own https address, and no other is asked", async () => {
    for (const url of [
      "http://my.orq.ai/v3/router",
      "https://my.orq.ai:8443/v3/router",
      "https://my.orq.ai.example.com/v3/router",
      "https://my.orq.ai/v3/other",
      "https://orq.ai/v3/router",
    ]) {
      expect(orqOrigin(url), url).toBeNull()
    }
    const { endpoint, provider } = await at("https://speech.example.com/router")
    expect((await orqModels(ctx, { endpoint })).models).toBeNull()
    expect((await orqModels(ctx, { provider: provider.id })).models).toBeNull()
    expect(sent).toEqual([])
    expect((await voiceTarget(ctx, provider)).defaultVoice).toBeNull()
  })
})
