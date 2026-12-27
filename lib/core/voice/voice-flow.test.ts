import { resetRateLimits } from "@kaperkunde/security"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken, setVoiceKeys } from "../api-tokens"
import type { VaultContext } from "../context"
import { buildGatewayServer, loadGatewayServers } from "../gateway"
import { readRequestLog } from "../request-log"
import { scratchDatabase } from "../test-db"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { forgetChannels } from "./channel"
import {
  announcement,
  FAKE_PUBLIC_URL,
  type FakePhone,
  signInPhone,
} from "./fake-phone"
import { newTurnId } from "./ids"
import { forgetVoiceLink } from "./link"

// A whole call as the owner's phone and a session have it: the phone's half
// through the API's own routes, the session's through the gateway.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const routes = {
  device: await import("@/app/api/voice/v1/device/route"),
  result: await import("@/app/api/voice/v1/device/results/[call_id]/route"),
  stream: await import("@/app/api/voice/v1/stream/route"),
  turns:
    await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route"),
  says: await import("@/app/api/voice/v1/conversations/[voice_id]/says/[say_id]/route"),
  providers: await import("@/app/api/voice/v1/voice/providers/route"),
  key: await import("@/app/api/voice/v1/voice/providers/[id]/key/route"),
}

const VOICE = `vc_${"g".repeat(26)}`
const KEY = "sk_flow_abcdefghijklmnop"
const HEARD = "Put the dentist in my calendar"

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let session: Client | null

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  session = null
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(async () => {
  await session?.close()
  forgetVoiceLink()
  forgetChannels()
  await cleanup()
})

type Route = (
  request: Request,
  context: { params: Promise<never> },
) => Promise<Response>

async function send(
  route: unknown,
  method: string,
  body?: unknown,
  params: Record<string, string> = {},
  query = "",
) {
  const response = await (route as Route)(
    new Request(`${FAKE_PUBLIC_URL}/api/voice/v1/x${query}`, {
      method,
      headers: phone.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(params) as Promise<never> },
  )

  return response
}

const json = async (response: Response) => {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

/** The phone's stream, read as it reads it. */
async function openStream() {
  const response = await send(
    routes.stream.GET,
    "GET",
    undefined,
    {},
    `?voice_id=${VOICE}`,
  )
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let raw = ""
  let read = 0

  return {
    raw: () => raw,
    close: () => reader.cancel(),
    /** The data of the next event of that name. */
    async next(name: string): Promise<Record<string, unknown>> {
      for (;;) {
        const end = raw.indexOf("\n\n", read)

        if (end < 0) {
          const { done, value } = await reader.read()
          if (done) throw new Error(`The stream ended before ${name}`)
          raw += decoder.decode(value)
          continue
        }

        const block = raw.slice(read, end)
        read = end + 2
        if (block.includes(`event: ${name}\n`)) {
          return JSON.parse(block.slice(block.indexOf("data: ") + 6))
        }
      }
    },
  }
}

async function connectSession(token: string) {
  const scope = {
    ...(await resolveApiToken(token))!,
    publicUrl: FAKE_PUBLIC_URL,
  }
  const server = buildGatewayServer(scope, await loadGatewayServers(scope))
  const [client, other] = InMemoryTransport.createLinkedPair()
  await server.connect(other)
  session = new Client({ name: "session", version: "1" })
  await session.connect(client)
}

type Answer = {
  isError?: boolean
  content: Array<{ text: string }>
  structuredContent: Record<string, unknown>
}

const run = async (entry: string, args: Record<string, unknown>) =>
  (await session!.callTool({ name: entry, arguments: args })) as Answer

it("is a call: signed in, announced, spoken with, its tools used, its key handed over until the box is unticked", async () => {
  phone = await signInPhone(ctx, { keys: true })
  const announced = await json(
    await send(
      routes.device.PUT,
      "PUT",
      announcement({ capabilities: { location: "off" } }),
    ),
  )
  expect(announced.status).toBe(200)
  const stream = await openStream()
  expect(await stream.next("hello")).toMatchObject({ share_keys: true })
  await stream.next("snapshot")

  // The session, on a token of its own that reaches the phone's tools.
  const { id: sessionToken, token } = await createApiToken(ctx, {
    name: "Session",
    allowAllServers: true,
  })
  const device = (
    await loadGatewayServers({
      ...(await resolveApiToken(token))!,
      publicUrl: FAKE_PUBLIC_URL,
    })
  ).find((server) => server.kind === "device")!
  await setToolAccess(ctx, sessionToken, device.id, "get_time", "allowed")
  await connectSession(token)

  // It speaks, and hears that the phone said it.
  const speaking = run("execute_write", {
    tool: "speak",
    arguments: { voice_id: VOICE, text: "Good morning.", wait: "spoken" },
  })
  const say = await stream.next("say")
  expect(say.text).toBe("Good morning.")
  for (const state of ["started", "finished"]) {
    const reported = await send(
      routes.says.POST,
      "POST",
      { state, spoken_chars: 13, at: new Date().toISOString() },
      { voice_id: VOICE, say_id: String(say.say_id) },
    )
    expect(reported.status).toBeLessThan(300)
  }
  expect((await speaking).structuredContent).toMatchObject({
    spoken: "finished",
  })

  // It listens, and gets what the owner says.
  const listening = run("execute_read", {
    tool: "listen",
    arguments: { voice_id: VOICE },
  })
  expect(await stream.next("listen_state")).toEqual({ held: true })
  const posted = await json(
    await send(
      routes.turns.POST,
      "POST",
      {
        turn_id: newTurnId(),
        n: 1,
        at: new Date().toISOString(),
        lang: "en",
        heard: HEARD,
        typed: false,
        go_ahead: false,
        local: [],
        handled_locally: false,
        interrupted: null,
        answer_to: null,
        option_id: null,
        session_id: null,
        session_attached: true,
      },
      { voice_id: VOICE },
    ),
  )
  expect(posted.body).toMatchObject({ route: "listen" })
  expect((await listening).structuredContent).toMatchObject({
    state: "heard",
    turns: [{ heard: HEARD }],
  })
  expect(await stream.next("turns_delivered")).toEqual({ through: 1 })

  // It uses a tool of the phone's, which the phone answers. One the phone
  // did not grant is not there.
  const found = await run("search", { query: "time on the owner's iPhone" })
  const said = found.content[0]!.text
  expect(said).toContain("get_time")
  expect(said).not.toContain("get_location")
  const [{ text: described } = { text: "" }] = (
    await run("search", { ref: "iphone/get_time" })
  ).content
  const handle = /"call_handle": "(ch_[a-z0-9_]+)"/.exec(described)![1]!
  const timing = run("execute_read", { call_handle: handle, arguments: {} })
  const call = await stream.next("tool_call")
  expect(call).toMatchObject({ tool: "get_time", arguments: {} })
  const time = {
    now: "2026-12-27T09:00:00+01:00",
    time_zone: "Europe/Amsterdam",
    utc_offset_minutes: 60,
    locale: "en-GB",
    uses_24_hour: true,
  }
  const settled = await send(
    routes.result.POST,
    "POST",
    { ok: true, result: time },
    { call_id: String(call.call_id) },
  )
  expect(settled.status).toBeLessThan(300)
  expect(JSON.stringify(await timing)).toContain("Europe/Amsterdam")

  // A key typed in the app becomes a secret, and is handed over.
  const added = await json(
    await send(routes.providers.POST, "POST", {
      kind: "elevenlabs",
      name: null,
      base_url: null,
      model: null,
      default_voice: "voice-1",
      key: KEY,
    }),
  )
  expect(added.status).toBe(201)
  const id = added.body.id as string
  const handOff = async () =>
    json(await send(routes.key.POST, "POST", undefined, { id }))
  expect(await handOff()).toMatchObject({ status: 200, body: { key: KEY } })

  // The owner unticks the box: the phone hears of it, and gets no key.
  await setVoiceKeys(ctx, phone.tokenId, false)
  expect(await handOff()).toMatchObject({
    status: 403,
    body: { error: { code: "keys_not_shared" } },
  })
  while ((await stream.next("config_changed")).what !== "token");
  await stream.close()

  // Neither the key nor a word of the call is anywhere else.
  const log = JSON.stringify(await readRequestLog(ctx))
  for (const text of [stream.raw(), log, JSON.stringify(added)]) {
    expect(text).not.toContain(KEY)
  }
  expect(log).not.toContain(HEARD)
  expect(log).not.toContain("Good morning")
}, 30_000)
