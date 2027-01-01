import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer, loadGatewayServers } from "../gateway"
import type { SendInit } from "../openapi/transport"
import { readRequestLog } from "../request-log"
import { createSecret } from "../secrets"
import { deleteServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { describedHandle } from "../test-handles"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { addChatGateway, requireChatGateway } from "./chat-config"
import {
  addVoiceProvider,
  changeVoiceProvider,
  onVoiceConfigChanged,
  type NewVoiceProvider,
  readVoiceProviders,
  removeVoiceProvider,
  requireVoiceProvider,
} from "./config"

let upstream: (url: URL) => Response
const asked: Array<{ url: string; init: SendInit }> = []

vi.mock("../openapi/transport", async (original) => ({
  ...(await original<object>()),
  send: async (url: string, init: SendInit) => {
    asked.push({ url, init })
    return upstream(new URL(url))
  },
}))

const { callVoiceSettingsTool, ensureVoiceServer } =
  await import("./settings-server")

const KEY = "sk_voice_abcdefghijklmnop"
const PUBLIC_URL = "https://alice.pcp.gg"
let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  asked.length = 0
  upstream = () => new Response("down", { status: 503 })
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(() => cleanup())

async function add(over: Omit<NewVoiceProvider, "addedBy">) {
  const { id } = await createSecret(ctx, {
    name: `Voice key ${Math.random()}`,
    value: KEY,
  })
  return addVoiceProvider(ctx, { ...over, addedBy: "owner" }, async () => id)
}

const run = (tool: string, args: Record<string, unknown>) =>
  callVoiceSettingsTool(ctx, { slug: "pcp-voice" }, tool, args, {
    publicUrl: PUBLIC_URL,
  })
const text = (result: { content: unknown }) => JSON.stringify(result.content)
const code = (result: { _meta?: Record<string, unknown> }) =>
  (result._meta?.["gg.pcp/error"] as { code?: string } | undefined)?.code

describe("change_voice", () => {
  it("sets the voice alone, the model alone and both, and says what was", async () => {
    const { id } = await add({
      kind: "elevenlabs",
      defaultModel: "eleven_flash_v2",
    })
    const changed = vi.fn()
    const stop = onVoiceConfigChanged(changed)
    const before = await requireVoiceProvider(ctx, id)

    const voice = await run("change_voice", { provider: id, voice: "v1" })
    expect(voice.structuredContent).toEqual({
      provider: { id, name: "ElevenLabs" },
      before: { model: "eleven_flash_v2", voice: null },
      after: { model: "eleven_flash_v2", voice: "v1" },
      in_use: { model: "eleven_flash_v2", voice: "v1" },
    })
    expect(text(voice)).toContain(
      "A phone in a call uses it from the next thing said",
    )
    expect(text(voice)).toContain("in the app itself")
    expect(changed).toHaveBeenCalledWith(ctx.vaultId)
    stop()

    expect(
      (
        await run("change_voice", {
          provider: "elevenlabs",
          model: "eleven_multilingual_v2",
        })
      ).structuredContent,
    ).toMatchObject({ after: { model: "eleven_multilingual_v2", voice: "v1" } })

    await run("change_voice", {
      provider: id,
      model: "eleven_flash_v2_5",
      voice: "v2",
    })
    expect(await requireVoiceProvider(ctx, id)).toEqual({
      ...before,
      defaultModel: "eleven_flash_v2_5",
      defaultVoice: "v2",
    })

    // What was there before takes it back, nothing set included.
    await run("change_voice", {
      provider: id,
      model: "eleven_flash_v2",
      voice: null,
    })
    expect(await requireVoiceProvider(ctx, id)).toEqual(before)
  })

  it("does not keep a voice with another maker's model at Orq's, and says so", async () => {
    const { id } = await add({ kind: "orq", defaultVoice: "aria" })
    const same = await run("change_voice", {
      provider: id,
      model: "elevenlabs/eleven_v3",
    })
    expect(same.structuredContent).toMatchObject({ after: { voice: "aria" } })

    const other = await run("change_voice", {
      provider: id,
      model: "google-ai/gemini-tts",
    })
    expect(other.structuredContent).toMatchObject({
      after: { model: "google-ai/gemini-tts", voice: null },
      in_use: { voice: null },
    })
    expect(text(other)).toContain("not kept with this model")

    const both = await run("change_voice", {
      provider: id,
      model: "elevenlabs/eleven_v3",
      voice: "Aoede",
    })
    expect(both.structuredContent).toMatchObject({ after: { voice: "Aoede" } })
  })

  it("refuses what the settings page refuses, and anything of the owner's", async () => {
    const { id } = await add({ kind: "elevenlabs", defaultVoice: "v1" })
    const mine = await add({
      kind: "openai_compatible",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "tts",
    })
    const before = await readVoiceProviders(ctx)

    const unknown = await run("change_voice", { provider: "vp_no", voice: "x" })
    expect(code(unknown)).toBe("not_found")
    expect(text(unknown)).toContain(id)

    for (const args of [
      { provider: id, model: "eleven_v3" },
      { provider: id, voice: "a\nb" },
      { provider: id },
      { provider: mine.id, model: null },
      { provider: id, voice: "v2", base_url: "https://evil.example" },
      { provider: id, voice: "v2", key: "sk-other" },
      { provider: id, voice: "v2", secret: "Other key" },
      { provider: id, voice: "v2", name: "Other" },
    ]) {
      const refused = await run("change_voice", args)
      expect(refused.isError, JSON.stringify(args)).toBe(true)
      expect(code(refused), JSON.stringify(args)).toBe("invalid_arguments")
    }
    expect(await readVoiceProviders(ctx)).toEqual(before)
  })
})

describe("list_voices", () => {
  it("names each provider with what it speaks with, asking nobody, and no key", async () => {
    const { id } = await add({ kind: "elevenlabs", defaultVoice: "v1" })
    const orq = await add({ kind: "orq" })
    await changeVoiceProvider(ctx, orq.id, {
      name: "Orq",
      defaultModel: "",
      defaultVoice: "",
      voices: [{ id: "mine", name: "Mine" }],
    })
    const listed = await run("list_voices", {})

    expect(listed.structuredContent).toEqual({
      providers: [
        {
          id,
          name: "ElevenLabs",
          kind: "elevenlabs",
          ready: true,
          problem: null,
          in_use: { model: "eleven_flash_v2_5", voice: "v1" },
          set: { model: null, voice: "v1" },
          kept_voices: [],
        },
        expect.objectContaining({
          id: orq.id,
          in_use: { model: "elevenlabs/eleven_flash_v2_5", voice: null },
          kept_voices: [{ id: "mine", name: "Mine" }],
        }),
      ],
    })
    expect(asked).toEqual([])
    expect(JSON.stringify(listed)).not.toMatch(/sk_voice|Voice key/)
  })

  it("has the page's lists for one provider, or says why not", async () => {
    const { id } = await add({ kind: "elevenlabs" })
    const failed = await run("list_voices", { provider: id })
    expect(failed.structuredContent).toMatchObject({
      choices: {
        other_models: false,
        voices: [],
        all_voices: false,
        voices_problem: "The voice provider answered HTTP 503.",
      },
    })

    upstream = () =>
      Response.json({
        voices: [
          { voice_id: "v1", name: "Aoede\u202e\n now", description: "Warm" },
          { voice_id: "v\n2", name: "Broken" },
        ],
        has_more: false,
      })
    const listed = await run("list_voices", { provider: id })
    expect(listed.structuredContent).toMatchObject({
      choices: {
        models: expect.arrayContaining([
          expect.objectContaining({ id: "eleven_flash_v2_5" }),
        ]),
        voices: [
          { id: "v1", name: "Aoede now", description: "Warm", languages: [] },
        ],
        all_voices: true,
        voices_problem: null,
      },
    })
    expect(JSON.stringify([failed, listed])).not.toContain(KEY)
  })

  it("has Orq's own models, with what they cost and whether they are on", async () => {
    const { id } = await add({ kind: "orq" })
    upstream = (url) =>
      Response.json(
        url.pathname === "/v2/models"
          ? [{ refId: "elevenlabs/eleven_v3", enabled: true }]
          : {
              data: [
                {
                  id: "elevenlabs/eleven_v3",
                  name: "Eleven v3",
                  provider: { id: "elevenlabs" },
                  endpoints: ["audio"],
                  modalities: { output: ["audio"] },
                },
              ],
            },
      )
    expect(
      (await run("list_voices", { provider: id })).structuredContent,
    ).toMatchObject({
      choices: {
        models: [
          {
            id: "elevenlabs/eleven_v3",
            maker: "ElevenLabs",
            price: null,
            turned_on: true,
            acts_out_tone_tags: true,
          },
        ],
        other_models: true,
        models_problem: null,
        voices: expect.arrayContaining([
          expect.objectContaining({ id: "sarah" }),
        ]),
        all_voices: false,
      },
    })
  })
})

describe("the server PCP Voice", () => {
  async function connect(token: string) {
    const scope = {
      ...(await resolveApiToken(token))!,
      publicUrl: PUBLIC_URL,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    return client
  }

  it("is there once there is a provider, once, and stays while there is one", async () => {
    expect(await ensureVoiceServer(ctx)).toBeNull()
    const { id } = await add({ kind: "elevenlabs" })
    const [first, second] = await Promise.all([
      ensureVoiceServer(ctx),
      ensureVoiceServer(ctx),
    ])
    expect(first).toBe(second)
    expect(await db().mcpServer.count({ where: { kind: "voice" } })).toBe(1)

    await expect(deleteServer(ctx, first!)).rejects.toThrow(/stays while/)
    await removeVoiceProvider(ctx, id)
    await deleteServer(ctx, first!)
    expect(await ensureVoiceServer(ctx)).toBeNull()
  })

  it("is there for a chat gateway alone too, with tools for its model that ask first", async () => {
    const { id: secretId } = await createSecret(ctx, {
      name: "Chat key",
      value: KEY,
    })
    const { id } = await addChatGateway(ctx, { kind: "orq", secretId })
    const serverId = (await ensureVoiceServer(ctx))!
    await expect(deleteServer(ctx, serverId)).rejects.toThrow(/stays while/)

    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const call_handle = await describedHandle(
      await connect(token),
      "pcp-voice",
      "change_chat_model",
    )
    const asks = await (
      await connect(token)
    ).callTool({
      name: "execute_write",
      arguments: { call_handle, arguments: { gateway: id, model: "m" } },
    })
    expect(asks.structuredContent).toMatchObject({ kind: "needs_owner" })
    expect((await requireChatGateway(ctx, id)).defaultModel).toBeUndefined()
  })

  it("asks the owner first, runs once allowed, again too, and is refused when blocked", async () => {
    const { id } = await add({ kind: "elevenlabs" })
    const serverId = (await ensureVoiceServer(ctx))!
    const { id: tokenId, token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const call_handle = await describedHandle(
      await connect(token),
      "pcp-voice",
      "change_voice",
    )
    const call = async (voice: string) =>
      (await connect(token)).callTool({
        name: "execute_write",
        arguments: { call_handle, arguments: { provider: id, voice } },
      })
    const voiceNow = async () =>
      (await requireVoiceProvider(ctx, id)).defaultVoice

    const asks = await call("v1")
    expect(asks.structuredContent).toMatchObject({ kind: "needs_owner" })
    expect(await voiceNow()).toBeUndefined()

    await setToolAccess(ctx, tokenId, serverId, "change_voice", "allowed")
    for (const voice of ["v1", "v2", "v1"]) {
      expect((await call(voice)).isError, voice).toBeFalsy()
      expect(await voiceNow()).toBe(voice)
    }

    // Each change has its line in the request log, without what was set.
    await vi.waitFor(async () => {
      const { entries } = await readRequestLog(ctx)
      const lines = entries.filter((line) =>
        JSON.stringify(line).includes("change_voice"),
      )
      expect(lines.length).toBeGreaterThanOrEqual(4)
      expect(JSON.stringify(lines)).not.toContain('"v2"')
    })

    await setToolAccess(ctx, tokenId, serverId, "change_voice", "blocked")
    expect((await call("v2")).isError).toBe(true)
    expect(await voiceNow()).toBe("v1")
  })

  it.each(["voice", "change voice", "speech model"])(
    "is found by %j, both tools",
    async (query) => {
      await add({ kind: "elevenlabs" })
      await ensureVoiceServer(ctx)
      const { token } = await createApiToken(ctx, {
        name: "Claude",
        allowAllServers: true,
      })
      const client = await connect(token)
      const found = JSON.stringify(
        await client.callTool({ name: "search", arguments: { query } }),
      )
      expect(found).toContain("change_voice")
      expect(found).toContain("list_voices")
    },
  )
})
