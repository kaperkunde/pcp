import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import type { SendInit, SendOptions } from "../openapi/transport"
import { createSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  addVoiceProvider,
  changeVoiceProvider,
  type NewVoiceProvider,
} from "./config"

type Sent = { url: string; init: SendInit; options: SendOptions }
let sent: Sent[] = []
let answer: (url: URL) => Response

vi.mock("../openapi/transport", async (original) => ({
  ...(await original<object>()),
  send: async (url: string, init: SendInit, options: SendOptions = {}) => {
    sent.push({ url, init, options })
    return answer(new URL(url))
  },
}))

const { listVoices } = await import("./voices")

const KEY = "sk_voice_abcdefghijklmnop"
let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  sent = []
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(() => cleanup())

async function add(over: Omit<NewVoiceProvider, "addedBy">) {
  const { id } = await createSecret(ctx, { name: "Key", value: KEY })
  return addVoiceProvider(ctx, { ...over, addedBy: "phone" }, async () => id)
}

const list = (id: string) =>
  listVoices({ ctx, publicUrl: "https://alice.pcp.gg" }, id)

const voice = (n: number) => ({
  voice_id: `v${n}`,
  name: `Voice ${n}`,
  labels: { language: "en" },
  verified_languages: n % 2 ? [{ language: "nl" }, { language: "en" }] : null,
  preview_url: n % 2 ? "https://cdn.example/a.mp3" : "http://cdn.example/a",
})

describe("a provider's voices", () => {
  it("are asked of ElevenLabs by PCP, page after page, at its own address only", async () => {
    answer = (url) =>
      Response.json(
        url.searchParams.get("next_page_token") === "more"
          ? { voices: [voice(2)], has_more: false }
          : { voices: [voice(1)], has_more: true, next_page_token: "more" },
      )
    const { id } = await add({ kind: "elevenlabs" })

    expect(await list(id)).toEqual({
      complete: true,
      voices: [
        {
          id: "v1",
          name: "Voice 1",
          description: null,
          languages: ["en", "nl"],
          preview_url: "https://cdn.example/a.mp3",
        },
        {
          id: "v2",
          name: "Voice 2",
          description: null,
          languages: ["en"],
          preview_url: null,
        },
      ],
    })
    for (const { url, init, options } of sent) {
      expect(url).toMatch(/^https:\/\/api\.elevenlabs\.io\/v2\/voices\?/)
      expect(url).not.toContain(KEY)
      expect(init.headers).toEqual({ "xi-api-key": KEY })
      expect(options).toEqual({ publicOnly: true })
    }
  })

  it("say in PCP's words why there are none", async () => {
    const { id } = await add({ kind: "elevenlabs" })
    answer = () => Response.json({ detail: `bad key ${KEY}` }, { status: 401 })
    await expect(list(id)).rejects.toMatchObject({
      code: "upstream",
      message: "The voice provider refused the key.",
    })
    answer = () => new Response("<html>")
    await expect(list(id)).rejects.toMatchObject({ code: "upstream" })
    answer = () => {
      throw new Error(`socket ${KEY}`)
    }
    await expect(list(id)).rejects.toMatchObject({
      code: "upstream",
      message: "The voice provider could not be reached.",
    })
  })

  it("are the kept ones for a provider PCP never asks", async () => {
    const mine = await add({
      kind: "openai_compatible",
      baseUrl: "https://api.example.com/v1",
      defaultVoice: "nova",
    })
    expect(await list(mine.id)).toMatchObject({
      complete: false,
      voices: [{ id: "nova", name: "nova" }],
    })
    await changeVoiceProvider(ctx, mine.id, {
      name: "Mine",
      defaultModel: "",
      defaultVoice: "",
      voices: [{ id: "alloy", name: "Alloy" }],
    })
    expect((await list(mine.id)).voices).toMatchObject([
      { id: "alloy", name: "Alloy" },
    ])
    expect(sent).toEqual([])
  })

  it("are Orq's as it names them, unasked", async () => {
    const { id } = await add({ kind: "orq" })
    const { voices, complete } = await list(id)
    expect(complete).toBe(false)
    expect(voices).toContainEqual(
      expect.objectContaining({ id: "sarah", name: "Sarah" }),
    )
    expect(sent).toEqual([])
  })
})
