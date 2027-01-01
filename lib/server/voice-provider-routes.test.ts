import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, revokeApiToken } from "@/lib/core/api-tokens"
import type { VaultContext } from "@/lib/core/context"
import { logDir } from "@/lib/core/data-dir"
import { db } from "@/lib/core/db"
import { readRequestLog } from "@/lib/core/request-log"
import { createSecret } from "@/lib/core/secrets"
import { scratchDatabase } from "@/lib/core/test-db"
import { setupVault } from "@/lib/core/vault"
import {
  addVoiceProvider,
  chooseVoice,
  readVoiceProviders,
} from "@/lib/core/voice/config"
import { type FakePhone, signInPhone } from "@/lib/core/voice/fake-phone"
import { TYPED_KEY_RATE, VOICE_LIST_RATE } from "@/lib/core/voice/limits"

// The voice API's provider routes as the phone meets them, and that a voice
// key is in the one answer of the hand-off and nowhere else: every answer,
// log line and console line of a whole flow is searched for it.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))
vi.mock("@/lib/core/openapi/transport", async (original) => ({
  ...(await original<object>()),
  // No provider is reached from a test; its answer quotes what it was sent.
  send: async (_url: string, init: { headers?: object }) =>
    Response.json({ detail: init.headers }, { status: 401 }),
}))

const hello = await import("@/app/api/voice/v1/hello/route")
const setup = await import("@/app/api/voice/v1/voice/route")
const providers = await import("@/app/api/voice/v1/voice/providers/route")
const voices =
  await import("@/app/api/voice/v1/voice/providers/[id]/voices/route")
const handoff =
  await import("@/app/api/voice/v1/voice/providers/[id]/key/route")
const speech = await import("@/app/api/voice/v1/voice/speech/route")
const mcp = await import("@/app/mcp/route")

const API = "https://alice.pcp.gg/api/voice/v1"
const KEY = "sk_typed_abcdefghijklmnop"

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
/** Everything PCP answered or printed, but the hand-off itself. */
let said: string[]

type Route = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>

async function ask(
  route: Route,
  method: string,
  where: string,
  {
    body,
    id,
    headers = phone.headers,
  }: { body?: unknown; id?: string; headers?: HeadersInit } = {},
) {
  const response = await route(
    new Request(`${API}${where}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(id ? { id } : {}) } as never,
  )
  const text = await response.text()
  if (!(route === handoff.POST && response.ok)) {
    said.push(text, JSON.stringify([...response.headers]))
  }
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const typed = (over: object = {}) => ({
  kind: "elevenlabs",
  name: null,
  base_url: null,
  model: null,
  default_voice: "voice-1",
  key: KEY,
  ...over,
})

const add = (over?: object) =>
  ask(providers.POST, "POST", "/voice/providers", { body: typed(over) })
const keyOf = (id: string, headers?: HeadersInit) =>
  ask(handoff.POST, "POST", `/voice/providers/${id}/key`, { id, headers })

beforeEach(async () => {
  resetRateLimits()
  said = []
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      said.push(args.map((one) => String(one?.stack ?? one)).join(" "))
    })
  }
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  resetRateLimits()
  await cleanup()
})

describe("the voice, with none set in PCP", () => {
  it("is left to an app that picks it, and told to one that cannot", async () => {
    const orq = typed({ kind: "orq", default_voice: null })
    const { body } = await ask(
      providers.POST,
      "POST",
      "/voice/providers?picks_voice=1",
      { body: orq },
    )
    expect(body).toMatchObject({ kind: "orq", default_voice: null })
    const voice = async (query = "") =>
      (await ask(setup.GET, "GET", `/voice${query}`)).body.providers[0]
        .default_voice
    expect(await voice("?picks_voice=1")).toBeNull()
    expect(await voice()).toBe("sarah")

    // The owner's own is everyone's.
    await chooseVoice(ctx, body.id, { voice: "george" })
    expect(await voice("?picks_voice=1")).toBe("george")
    expect(await voice()).toBe("george")
  })
})

describe("a voice key", () => {
  it("typed in the app is in the hand-off's answer and in no other, no log and no error", async () => {
    const added = await add()
    expect(added).toMatchObject({
      status: 201,
      body: {
        kind: "elevenlabs",
        driver: "elevenlabs_ws",
        default_voice: "voice-1",
        key: { state: "shared", version: expect.any(String) },
        ready: true,
      },
    })
    const { id } = added.body

    expect((await ask(setup.GET, "GET", "/voice")).body).toMatchObject({
      share_keys: true,
      providers: [added.body],
      candidates: [],
      self_hosted: { state: "not_installed" },
    })
    expect((await ask(hello.GET, "GET", "/hello")).body.voice).toEqual({
      providers: 1,
      any_ready: true,
    })
    // The provider answers with the header it was sent: none of it comes out.
    expect(
      await ask(voices.GET, "GET", `/voice/providers/${id}/voices`, { id }),
    ).toMatchObject({ status: 502, body: { error: { code: "upstream" } } })

    const handed = await keyOf(id)
    expect(handed).toEqual({
      status: 200,
      body: {
        provider_id: id,
        driver: "elevenlabs_ws",
        base_url: "https://api.elevenlabs.io",
        auth: { header: "xi-api-key", prefix: "" },
        key: KEY,
        version: added.body.key.version,
      },
    })

    // Every way to be refused.
    expect((await add()).body.error.code).toBe("conflict")
    expect((await add({ key: `${KEY}\u0007` })).body.error.code).toBe(
      "validation",
    )
    expect(
      (await add({ kind: "orq", base_url: `https://x.example/?k=${KEY}` }))
        .status,
    ).toBe(400)
    expect((await keyOf("vp_none")).body.error.code).toBe("not_found")
    expect(
      (
        await ask(speech.POST, "POST", "/voice/speech", {
          body: {
            provider_id: id,
            voice: "v",
            text: "Hi",
            format: "pcm_s16le_24000",
            timestamps: false,
          },
        })
      ).body.error,
    ).toMatchObject({ code: "validation", field: "provider_id" })
    await db().apiToken.update({
      where: { id: phone.tokenId },
      data: { voiceKeys: false },
    })
    expect(await keyOf(id)).toMatchObject({
      status: 403,
      body: { error: { code: "keys_not_shared" } },
    })
    expect(
      (await ask(setup.GET, "GET", "/voice")).body.providers[0].key,
    ).toEqual({ state: "not_shared", version: null })

    const files = await readdir(logDir())
    const log = await Promise.all(
      files.map((file) => readFile(path.join(logDir(), file), "utf8")),
    )
    // As the owner's Log page opens the lines, whose names are sealed.
    log.push(JSON.stringify(await readRequestLog(ctx)))
    expect(log.at(-1)).toContain("voice_key")
    expect(`${said.join("\n")}${log.join("\n")}`).not.toContain(KEY)
  })

  it("goes to no other token, by this route or at /mcp", async () => {
    const { id: secretId } = await createSecret(ctx, {
      name: "Eleven",
      value: KEY,
    })
    const { id } = await addVoiceProvider(
      ctx,
      { kind: "elevenlabs", addedBy: "owner" },
      async () => secretId,
    )
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      manageEndpoints: true,
    })
    const as = (bearer: string) => ({
      ...phone.headers,
      authorization: `Bearer ${bearer}`,
    })
    expect(await keyOf(id, as(token))).toMatchObject({
      status: 403,
      body: { error: { code: "not_voice_device" } },
    })
    expect((await keyOf(id, as("pcp_nope"))).status).toBe(401)
    expect((await keyOf(id, {})).status).toBe(401)

    // Neither the assistant nor the phone itself finds it at /mcp.
    const rpc = async (bearer: string, tool: string, args: object) => {
      const response = await mcp.POST(
        new Request("https://alice.pcp.gg/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: args },
          }),
        }),
      )
      const text = await response.text()
      said.push(text)
      return { status: response.status, text }
    }
    expect((await rpc(phone.accessToken, "search", {})).status).toBe(403)
    for (const [tool, args] of [
      ["search", { query: "voice key elevenlabs" }],
      ["execute_read", { tool: "list_secrets", arguments: {} }],
      ["execute_read", { tool: "get_settings", arguments: {} }],
      ["execute_read", { tool: "voice_key", arguments: { id } }],
    ] as const) {
      expect((await rpc(token, tool, args)).status).toBe(200)
    }

    await revokeApiToken(ctx, phone.tokenId)
    expect((await keyOf(id)).status).toBe(401)
    expect(said.join("\n")).not.toContain(KEY)
  })

  it("typed for another address is never sent there by PCP", async () => {
    let reached = 0
    const server = createServer((_request, response) => {
      reached += 1
      response.end("{}")
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const { port } = server.address() as AddressInfo

    expect(
      (
        await add({
          kind: "openai_compatible",
          base_url: `https://127.0.0.1:${port}/v1`,
        })
      ).status,
    ).toBe(400)
    const { body } = await add({
      kind: "openai_compatible",
      name: "Mine",
      base_url: "https://api.example.com/v1",
      model: "speaker-1",
    })
    expect(
      await ask(voices.GET, "GET", `/voice/providers/${body.id}/voices`, {
        id: body.id,
      }),
    ).toMatchObject({
      status: 200,
      body: { complete: false, voices: [{ id: "voice-1" }] },
    })
    expect(reached).toBe(0)
    server.close()
  })

  it("is typed, and voices are listed, so many times", async () => {
    for (let n = 0; n < TYPED_KEY_RATE.max; n++) {
      expect((await add({ key: "short" })).status).toBe(400)
    }
    // A body that is refused counts too: the limit is on asking.
    expect((await add()).status).toBe(429)
    expect(await readVoiceProviders(ctx)).toEqual([])

    const list = () =>
      ask(voices.GET, "GET", "/voice/providers/vp_x/voices", { id: "vp_x" })
    for (let n = 0; n < VOICE_LIST_RATE.max; n++) {
      expect((await list()).status).toBe(404)
    }
    expect((await list()).status).toBe(429)
  })
})
