import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { updateEndpoint } from "../endpoints"
import { createSecret, deleteSecret, updateSecret } from "../secrets"
import { getSetting, setSetting } from "../settings"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  addVoiceProvider,
  changeVoiceProvider,
  checkVoiceUrl,
  onVoiceConfigChanged,
  readVoiceProviders,
  removeVoiceProvider,
  renewEndpointProvider,
  SETTING_VOICE,
} from "./config"
import { MAX_VOICE_PROVIDERS } from "./limits"
import { parseTypedVoices, VOICE_KIND_INFO } from "./providers"
import { voiceSetup, voiceSummary } from "./setup"
import { speechEndpoint, speechEndpoints, voiceTarget } from "./target"
import { speechEndpointFixture } from "./test-speech"

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(() => cleanup())

const secret = async (name = "Voice key") =>
  (await createSecret(ctx, { name, value: "sk-voice-0123456789" })).id

const setupNow = () =>
  voiceSetup(
    {
      ctx,
      shareKeys: true,
      publicUrl: "https://alice.pcp.gg",
    } as Parameters<typeof voiceSetup>[0],
    { picksVoice: true },
  )

async function elevenLabs(secretId?: string) {
  const id = secretId ?? (await secret())
  return addVoiceProvider(
    ctx,
    { kind: "elevenlabs", addedBy: "owner" },
    async () => id,
  )
}

describe("the voice setting", () => {
  it("holds ids only, and counts what does not read as none", async () => {
    const provider = await elevenLabs()
    expect(provider).toMatchObject({
      id: expect.stringMatching(/^vp_/),
      name: "ElevenLabs",
      addedBy: "owner",
    })
    expect(await readVoiceProviders(ctx)).toEqual([provider])
    expect(await getSetting(ctx, SETTING_VOICE)).not.toContain("sk-voice")

    await setSetting(
      ctx,
      SETTING_VOICE,
      JSON.stringify({ providers: [{ id: "x" }, provider] }),
    )
    expect(await readVoiceProviders(ctx)).toEqual([provider])
    await setSetting(ctx, SETTING_VOICE, "{")
    expect(await readVoiceProviders(ctx)).toEqual([])
  })

  it("takes one provider of a kind and address, at most so many, each with a text secret of the vault", async () => {
    await elevenLabs()
    await expect(elevenLabs(await secret("Second"))).rejects.toThrow(/already/)
    await expect(
      addVoiceProvider(
        ctx,
        { kind: "orq", addedBy: "owner" },
        async () => "none",
      ),
    ).rejects.toThrow(/from your secrets/)
    await expect(
      addVoiceProvider(ctx, { kind: "orq", addedBy: "owner" }),
    ).rejects.toThrow(/Choose the secret/)
    const { id: code } = await createSecret(ctx, {
      name: "Code",
      kind: "totp",
      value: "JBSWY3DPEHPK3PXP",
    })
    await expect(
      addVoiceProvider(
        ctx,
        { kind: "orq", addedBy: "owner" },
        async () => code,
      ),
    ).rejects.toThrow(/from your secrets/)

    const id = await secret("Many")
    for (let n = 1; n < MAX_VOICE_PROVIDERS; n++) {
      await addVoiceProvider(
        ctx,
        {
          kind: "openai_compatible",
          baseUrl: `https://v${n}.example.com`,
          addedBy: "owner",
        },
        async () => id,
      )
    }
    await expect(
      addVoiceProvider(ctx, { kind: "orq", addedBy: "owner" }, async () => id),
    ).rejects.toThrow(/at most/)
  })

  it("loses none of two changes made at once", async () => {
    const id = await secret()
    await Promise.all(
      ["a", "b", "c"].map((host) =>
        addVoiceProvider(
          ctx,
          {
            kind: "openai_compatible",
            baseUrl: `https://${host}.example.com`,
            addedBy: "owner",
          },
          async () => id,
        ),
      ),
    )
    expect(await readVoiceProviders(ctx)).toHaveLength(3)
  })

  it("changes a name, model, voice and voices, and only to a model the driver takes", async () => {
    const { id } = await elevenLabs()
    const change = {
      name: "Eleven",
      defaultModel: "eleven_multilingual_v2",
      defaultVoice: "abc",
      voices: [],
    }
    await changeVoiceProvider(ctx, id, change)
    expect((await readVoiceProviders(ctx))[0]).toMatchObject({
      name: "Eleven",
      defaultModel: "eleven_multilingual_v2",
      defaultVoice: "abc",
      secretId: expect.any(String),
    })
    await expect(
      changeVoiceProvider(ctx, id, { ...change, defaultModel: "eleven_v3" }),
    ).rejects.toThrow(/in the list/)
    await expect(
      changeVoiceProvider(ctx, id, { ...change, name: "two\nlines" }),
    ).rejects.toThrow(/one line/)

    await removeVoiceProvider(ctx, id)
    expect(await readVoiceProviders(ctx)).toEqual([])
    await expect(removeVoiceProvider(ctx, id)).rejects.toThrow()
  })

  it("tells who listens of a change and of a new value of its key, and of no other secret's", async () => {
    const heard: string[] = []
    const stop = onVoiceConfigChanged((vaultId) => heard.push(vaultId))
    const id = await secret()
    const other = await secret("Other")
    await elevenLabs(id)
    expect(heard).toEqual([ctx.vaultId])
    const before = (await setupNow()).providers[0]!.key.version

    await updateSecret(ctx, id, { value: "sk-voice-0123456789" })
    await updateSecret(ctx, other, { value: "sk-other-new-0123456789" })
    expect(heard).toHaveLength(1)

    await updateSecret(ctx, id, { value: "sk-voice-new-0123456789" })
    expect(heard).toHaveLength(2)
    expect((await setupNow()).providers[0]!.key.version).not.toBe(before)

    stop()
    await removeVoiceProvider(ctx, (await readVoiceProviders(ctx))[0]!.id)
    expect(heard).toHaveLength(2)
  })
})

describe("an address someone types", () => {
  it("is https, public and without a login", () => {
    expect(checkVoiceUrl(" https://api.example.com/v1/ ")).toBe(
      "https://api.example.com/v1",
    )
    expect(checkVoiceUrl("https://api.example.com/v1/audio/speech")).toBe(
      "https://api.example.com/v1",
    )

    for (const url of [
      "nonsense",
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://api.example.com/?key=1",
      "https://api.example.com/#x",
      "https://localhost/v1",
      "https://127.0.0.1",
      "https://10.0.0.4/v1",
      "https://169.254.169.254",
      "https://[::1]/",
      "https://[fd00::1]/",
      "https://0x7f000001/",
      "https://nas",
      "https://nas.local",
      "https://nas.local.",
      "https://db.internal/v1",
    ]) {
      expect(() => checkVoiceUrl(url), url).toThrow()
    }
  })
})

describe("what a provider comes to", () => {
  it("has presets with models of today, none of OpenAI's own", () => {
    for (const info of Object.values(VOICE_KIND_INFO)) {
      expect(info.models.some(({ id }) => /openai|tts-1|gpt/.test(id))).toBe(
        false,
      )
      if (info.defaultModel) {
        expect(info.models.map(({ id }) => id)).toContain(info.defaultModel)
      }
    }
  })

  it("is ready with its secret and a model, and says what is missing", async () => {
    await elevenLabs()
    const id = await secret("Other")
    await addVoiceProvider(
      ctx,
      {
        kind: "openai_compatible",
        name: "Mine",
        baseUrl: "https://api.example.com/v1",
        addedBy: "owner",
      },
      async () => id,
    )
    const { providers, self_hosted, candidates } = await setupNow()
    expect(providers).toMatchObject([
      {
        kind: "elevenlabs",
        driver: "elevenlabs_ws",
        base_url: "https://api.elevenlabs.io",
        default_model: "eleven_flash_v2_5",
        default_voice: null,
        key: { state: "shared", version: expect.any(String) },
        ready: true,
      },
      { name: "Mine", driver: "openai_speech", models: [], ready: false },
    ])
    expect(candidates).toEqual([])
    expect(self_hosted).toEqual({
      state: "not_installed",
      url: "https://alice.pcp.gg/plugins/voice",
    })
    expect(await voiceSummary({ ctx })).toEqual({
      providers: 2,
      any_ready: true,
    })
  })

  it("keeps the secret from being deleted while it is its key", async () => {
    const id = await secret()
    await elevenLabs(id)
    await expect(deleteSecret(ctx, id)).rejects.toThrow(/used by Voice/)
  })

  it("reads voices as typed", () => {
    expect(parseTypedVoices("alloy\n\n nova | Nova, warm \n")).toEqual([
      { id: "alloy", name: "alloy" },
      { id: "nova", name: "Nova, warm" },
    ])
    expect(parseTypedVoices("| nameless")).toBeNull()
  })
})

describe("an API endpoint that can speak", () => {
  it("is offered, and becomes a provider only by the owner's press", async () => {
    const { id, secretId } = await speechEndpointFixture(ctx)
    expect(await speechEndpoint(ctx, id)).toEqual({
      id,
      name: "Speech API",
      baseUrl: "https://speech.example.com/v1",
      auth: { header: "Authorization", prefix: "Bearer " },
      secretId,
    })

    const before = await setupNow()
    expect(before.providers).toEqual([])
    expect(before.candidates).toEqual([
      {
        kind: "endpoint",
        name: "Speech API",
        url: `https://alice.pcp.gg/settings/voice?use=${id}`,
      },
    ])

    await addVoiceProvider(
      ctx,
      {
        kind: "endpoint",
        name: "Speech API",
        endpointId: id,
        baseUrl: "https://speech.example.com/v1",
        defaultModel: "speaker-1",
        addedBy: "owner",
      },
      async () => secretId,
    )
    const after = await setupNow()
    expect(after.candidates).toEqual([])
    expect(after.providers).toMatchObject([
      {
        kind: "endpoint",
        base_url: "https://speech.example.com/v1",
        default_model: "speaker-1",
        ready: true,
      },
    ])
  })

  it("asks for the press again once its address or key changed", async () => {
    const { id, secretId } = await speechEndpointFixture(ctx)
    const provider = await addVoiceProvider(
      ctx,
      {
        kind: "endpoint",
        endpointId: id,
        baseUrl: "https://speech.example.com/v1",
        defaultModel: "speaker-1",
        addedBy: "owner",
      },
      async () => secretId,
    )
    const move = (baseUrl: string, authSecretId: string) =>
      updateEndpoint(ctx, id, {
        name: "Speech API",
        baseUrl,
        specSource: "upload",
        readOnly: false,
        authType: "header",
        authSecretId,
        authHeaderName: "Authorization",
        authValueTemplate: "Bearer {{secret}}",
      })
    const problem = async () =>
      (await voiceTarget(ctx, (await readVoiceProviders(ctx))[0]!)).problem
    expect(await problem()).toBeNull()

    await move("https://elsewhere.example.com/v1", secretId)
    expect(await problem()).toMatch(/Use for voice again/)
    expect((await setupNow()).candidates).toHaveLength(1)
    await renewEndpointProvider(ctx, provider.id, {
      baseUrl: "https://elsewhere.example.com/v1",
      secretId,
    })
    expect(await problem()).toBeNull()

    await move("https://elsewhere.example.com/v1", await secret("Another"))
    expect(await problem()).toMatch(/Use for voice again/)
    expect(await readVoiceProviders(ctx)).toHaveLength(1)
  })

  it("is not one without a speech operation, at a private address or with another sign-in", async () => {
    await speechEndpointFixture(ctx, { path: "/speech" })
    await speechEndpointFixture(ctx, { path: "/{who}/audio/speech" })
    await speechEndpointFixture(ctx, {
      baseUrl: "https://192.168.1.4/v1",
      publicOnly: false,
    })
    await speechEndpointFixture(ctx, {
      baseUrl: "http://speech.example.com/v1",
    })
    await speechEndpointFixture(ctx, { authValueTemplate: "{{secret}}:x" })
    await speechEndpointFixture(ctx, { authType: "none", authSecretId: null })
    const extra = await secret("Extra")
    await speechEndpointFixture(ctx, {
      authExtraHeaders: [
        { headerName: "X-Two", valueTemplate: "{{secret}}", secretId: extra },
      ],
    })
    expect(await speechEndpoints(ctx)).toEqual([])
  })
})
