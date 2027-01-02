import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { revokeApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import type { SendInit, SendOptions } from "../openapi/transport"
import { readRequestLog } from "../request-log"
import { createSecret } from "../secrets"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { deviceChannel, endForRestart, forgetChannels } from "./channel"
import { addChatGateway, changeChatGateway } from "./chat-config"
import { forgetChatModels } from "./chat-models"
import { type FakeChat, startFakeChat } from "./fake-chat"
import { type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import { newTurnId, newVoiceId } from "./ids"
import { forgetVoiceLink } from "./link"
import { CHAT_RESUME_MS } from "./limits"

// A plain chat as the phone meets it: its requests, its stream, and a model
// that writes over a real connection.

const GATEWAY = "https://models.example.com"
let fake: FakeChat

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))
vi.mock("../openapi/transport", async (original) => {
  const real = await original<typeof import("../openapi/transport")>()
  return {
    ...real,
    send: (url: string, init: SendInit, options: SendOptions) => {
      if (!url.startsWith(GATEWAY)) return real.send(url, init, options)
      expect(options.publicOnly).toBe(true)
      return real.send(url.replace(GATEWAY, fake.url), init, {})
    },
  }
})
vi.mock("./limits", async (original) => ({
  ...(await original<typeof import("./limits")>()),
  CHAT_RETRY_MS: [5, 5, 5],
}))

const API = "https://alice.pcp.gg/api/voice/v1"
const route = {
  stream: await import("@/app/api/voice/v1/stream/route"),
  sessions: await import("@/app/api/voice/v1/sessions/route"),
  join: await import("@/app/api/voice/v1/conversations/[voice_id]/session/route"),
  turns:
    await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route"),
  state:
    await import("@/app/api/voice/v1/conversations/[voice_id]/state/route"),
  says: await import("@/app/api/voice/v1/conversations/[voice_id]/says/[say_id]/route"),
  remove: await import("@/app/api/voice/v1/conversations/delete/route"),
  providers: await import("@/app/api/voice/v1/sessions/providers/route"),
  options:
    await import("@/app/api/voice/v1/sessions/providers/[provider_id]/options/route"),
}

const KEY = "sk-chat-abcdefghijklmnop"
let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let gateway: string
let voice: string
let n: number

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  forgetChatModels()
  fake = await startFakeChat()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: true })
  const { id: secretId } = await createSecret(ctx, {
    name: "Chat key",
    value: KEY,
  })
  gateway = (
    await addChatGateway(ctx, {
      kind: "openai_compatible",
      name: "Models",
      baseUrl: `${GATEWAY}/v1/chat/completions`,
      secretId,
      defaultModel: "small-1",
    })
  ).id
  voice = newVoiceId()
  n = 0
})

afterEach(async () => {
  forgetVoiceLink()
  forgetChannels()
  await fake.close()
  await cleanup()
})

type Route = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>

async function post(
  handler: unknown,
  body: unknown,
  params: Record<string, string> = { voice_id: voice },
) {
  const response = await (handler as Route)(
    new Request(`${API}/x`, {
      method: "POST",
      headers: { ...phone.headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  )
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const start = (over: Record<string, unknown> = {}) =>
  post(route.sessions.POST, {
    voice_id: voice,
    repo: null,
    branch: null,
    title: null,
    lang: "en",
    expressive: true,
    show: true,
    device_tools: [],
    provider: gateway,
    ...over,
  })

const turn = (heard: string, over: Record<string, unknown> = {}) =>
  post(route.turns.POST, {
    turn_id: newTurnId(),
    n: ++n,
    at: new Date().toISOString(),
    lang: "en-GB",
    heard,
    typed: false,
    go_ahead: false,
    local: [],
    handled_locally: false,
    interrupted: null,
    answer_to: null,
    option_id: null,
    session_id: channel().sessionId,
    session_attached: true,
    provider: gateway,
    ...over,
  })

const report = (sayId: string, state: string, chars = 0) =>
  post(
    route.says.POST,
    { state, spoken_chars: chars, at: new Date().toISOString() },
    { voice_id: voice, say_id: sayId },
  )

const channel = () => deviceChannel(ctx.vaultId, phone.tokenId, voice)
const events = () =>
  channel().ring.map(({ event, data }) => ({
    event,
    data: data as Record<string, unknown>,
  }))
const says = () =>
  events()
    .filter(({ event }) => event === "say")
    .map(({ data }) => data as { say_id: string; text: string })
const errors = () =>
  events()
    .filter(({ event }) => event === "chat_error")
    .map(({ data }) => data)
/** Until the chat waits for the owner again. */
const answered = () =>
  vi.waitFor(() => expect(channel().chat?.listening).toBe(true), 3_000)
/** The same, and the phone said all of it. */
const heardOut = async () => {
  await answered()
  for (const { state, say } of channel().says.values()) {
    if (state === "waiting") await report(say.say_id, "finished", 999)
  }
}
const lastAsked = () => fake.asked.at(-1)!.messages

describe("a plain chat", () => {
  it("is offered to the phone, and is never the default", async () => {
    fake.models = {
      data: [
        { id: "small-1", context_length: 8192 },
        { id: "text-embedding-3" },
        { id: "big-1", name: "Big" },
      ],
    }
    const get = async (handler: unknown, params = {}) =>
      (
        await (handler as Route)(
          new Request(`${API}/x`, { headers: phone.headers }),
          { params: Promise.resolve(params) },
        )
      ).json()

    expect(await get(route.providers.GET)).toEqual({
      providers: [
        expect.objectContaining({
          id: gateway,
          kind: "chat",
          name: "Models",
          default: false,
          server: null,
          state: "ready",
          offers: {
            models: true,
            environments: false,
            connectors: false,
            rename: false,
          },
        }),
      ],
    })
    expect(await get(route.options.GET, { provider_id: gateway })).toEqual({
      provider: gateway,
      models: [
        { id: "small-1", name: "small-1", default: true },
        { id: "big-1", name: "Big", default: false },
      ],
      environments: null,
      left: [],
    })
  })

  it("starts without asking the model anything, once", async () => {
    const first = await start({ system_prompt: "You are Bo." })
    expect(first).toEqual({
      status: 201,
      body: {
        provider: gateway,
        session_id: expect.stringMatching(/^chat_/),
        routine_id: null,
        url: null,
        title: "small-1",
        connectors: [],
        note: null,
      },
    })
    expect(await start({ model: "other" })).toEqual(first)
    expect(channel().attached).toBe(true)
    expect(events()).toContainEqual({
      event: "listen_state",
      data: { held: true },
    })
    expect(fake.asked).toEqual([])
    expect(says()).toEqual([])
  })

  it("says the answer as it is written, and no reasoning or markdown", async () => {
    let more = () => {}
    fake.answers = [
      ({ write, end }) => {
        write("<think>Hmm, ")
        write("well.</think>**Yes.** ")
        more = () => {
          write("See [the form](https://shop.example.com/r).")
          end()
        }
      },
    ]
    await start({ system_prompt: "You are Bo.", first_line: true })
    expect((await turn("Can I return it?")).body.route).toBe("message")
    await vi.waitFor(() => expect(says()).toHaveLength(1))
    // The first sentence is said while the model still writes.
    expect(says()[0]!.text).toBe("Yes.")
    expect(channel().chat!.listening).toBe(false)
    more()
    await answered()

    expect(says().map(({ text }) => text)).toEqual(["Yes.", "See the form."])
    expect(events().find(({ event }) => event === "show")?.data).toMatchObject({
      say_id: says()[1]!.say_id,
      links: [{ url: "https://shop.example.com/r" }],
    })
    const order = events().map(({ event, data }) =>
      event === "listen_state" ? `listen ${String(data.held)}` : event,
    )
    expect(order.slice(0, 4)).toEqual([
      "listen true",
      "turns_delivered",
      "listen false",
      "say",
    ])
    expect(order.at(-1)).toBe("listen true")

    expect(fake.keys).toEqual([`Bearer ${KEY}`])
    expect(Object.keys(fake.asked[0]!).sort()).toEqual([
      "messages",
      "model",
      "stream",
    ])
    expect(lastAsked()).toEqual([
      {
        role: "system",
        content: expect.stringMatching(
          /read aloud.*begin with the answer.*\n\nYou are Bo\.$/s,
        ),
      },
      { role: "user", content: "Can I return it?" },
    ])
    expect(await readRequestLog(ctx, {})).toMatchObject({
      entries: [{ tool: "voice_chat", outcome: "ok", secret: "Chat key" }],
    })
  })

  it("leaves out reasoning a gateway gives apart, and answers that come whole", async () => {
    fake.answers = [
      { reasoning: ["Secret thought."], pieces: ["Four."] },
      { whole: "Five." },
    ]
    await start()
    await turn("Two and two?")
    await answered()
    await turn("And one?")
    await answered()
    expect(says().map(({ text }) => text)).toEqual(["Four.", "Five."])
    expect(JSON.stringify(events())).not.toContain("Secret thought")
  })

  it("stops the model when the owner speaks, and tells it what they heard", async () => {
    let stopped: Promise<void> = Promise.resolve()
    fake.answers = [
      ({ write, closed }) => {
        stopped = closed
        write("There are three planets here. ")
        write("The first is Mars. The second ")
      },
    ]
    await start()
    await turn("Tell me about planets.")
    await vi.waitFor(() => expect(says()).toHaveLength(2))
    const [first, second] = says()
    await report(first!.say_id, "started")
    await turn("Only one please.", {
      interrupted: {
        say_id: first!.say_id,
        spoken: "There are three",
        unspoken: "planets here. The first is Mars.",
        dropped: [second!.say_id],
      },
    })
    await stopped
    await answered()

    expect(lastAsked().slice(1)).toEqual([
      { role: "user", content: "Tell me about planets." },
      { role: "assistant", content: "There are three…" },
      { role: "user", content: "Only one please." },
    ])
    expect(says().map(({ text }) => text)).toEqual([
      "There are three planets here.",
      "The first is Mars.",
      "Fine.",
    ])
    expect(
      events().find(({ event }) => event === "say_cancel")?.data.say_ids,
    ).toEqual([first!.say_id, second!.say_id])
  })

  it("knows from the phone's reports how far a line came", async () => {
    fake.answers = [{ pieces: ["One two three. Four five six."] }]
    await start()
    await turn("Count.")
    await answered()
    const [first, second] = says()
    await report(first!.say_id, "finished", 14)
    await report(second!.say_id, "started")
    await report(second!.say_id, "interrupted", 4)
    await turn("Go on.")
    await answered()
    expect(lastAsked()[2]).toEqual({
      role: "assistant",
      content: "One two three. Four…",
    })
  })

  it("asks nothing for news of the phone's, which ends no answer", async () => {
    let finish = () => {}
    fake.answers = [
      ({ write, end }) => {
        write("One. ")
        finish = end
      },
    ]
    await start()
    await turn("Hi.")
    await vi.waitFor(() => expect(says()).toHaveLength(1))
    const news = { kind: "filler", text: "Let me think.", at: "x" }
    await turn("", { local: [news], handled_locally: true })
    await turn("", { local: [news] })
    expect(channel().chat!.listening).toBe(false)
    finish()
    await answered()
    expect(fake.asked).toHaveLength(1)
    expect(channel().deliveredThrough).toBe(3)
  })

  it("takes a turn back that the owner wrote anew, with all after it", async () => {
    await start()
    await turn("First.")
    await heardOut()
    await turn("Secnod.")
    await heardOut()
    await turn("Third.")
    await heardOut()
    await turn("Second.", { edits: 2 })
    await heardOut()
    expect(
      lastAsked()
        .filter(({ role }) => role === "user")
        .map(({ content }) => content),
    ).toEqual(["First.", "Second."])
  })

  it("takes a turn once, however often it is sent", async () => {
    await start()
    const turn_id = newTurnId()
    await turn("Hi.", { turn_id })
    expect((await turn("Hi.", { turn_id, n: 1 })).body.route).toBe("duplicate")
    await answered()
    expect(fake.asked).toHaveLength(1)
  })
})

describe("when the model does not answer", () => {
  it("asks again after as long as the gateway says, and tells the phone", async () => {
    fake.answers = [
      { status: 429, headers: { "Retry-After": "0.02" } },
      { status: 503 },
      { pieces: ["Here."] },
    ]
    await start()
    await turn("Hi.")
    await answered()
    expect(errors()).toEqual([
      { code: "rate_limited", retry_after_ms: 20 },
      { code: "upstream", retry_after_ms: 5 },
    ])
    expect(says().map(({ text }) => text)).toEqual(["Here."])
  })

  it.each([
    ["a wrong key", 401, { error: { message: "bad key sk-1" } }],
    ["an unknown model", 404, { error: { message: "no such model" } }],
    ["no credit", 429, { error: { code: "insufficient_quota" } }],
  ])(
    "gives up at once for %s, without the gateway's words",
    async (_what, status, body) => {
      fake.answers = [{ status, body }]
      await start()
      await turn("Hi.")
      await answered()
      expect(errors()).toEqual([{ code: "refused", retry_after_ms: null }])
      expect(fake.asked).toHaveLength(1)
      expect(JSON.stringify(events())).not.toMatch(/bad key|no such|quota/)
      expect(
        events()
          .slice(-2)
          .map(({ event }) => event),
      ).toEqual(["chat_error", "listen_state"])
    },
  )

  it("gives up after a few times, and on a wait that is too long", async () => {
    fake.answers = Array.from({ length: 9 }, () => ({ status: 500 }))
    await start()
    await turn("Hi.")
    await answered()
    expect(fake.asked).toHaveLength(4)
    expect(errors().at(-1)).toEqual({ code: "upstream", retry_after_ms: null })

    fake.answers = [{ status: 429, headers: { "Retry-After": "3600" } }]
    await turn("Hi?")
    await answered()
    expect(errors().at(-1)).toEqual({
      code: "rate_limited",
      retry_after_ms: null,
    })
  })

  it("keeps what was said of an answer that broke off, and says so", async () => {
    fake.answers = [{ pieces: ["It is Mars. Or "], cutOff: true }]
    await start()
    await turn("Which?")
    await answered()
    expect(says()).toHaveLength(1)
    expect(fake.asked).toHaveLength(1)
    expect(errors()).toEqual([{ code: "upstream", retry_after_ms: null }])
  })

  it("never ends in silence when a model only thinks", async () => {
    fake.answers = Array.from({ length: 4 }, () => ({
      pieces: ["<think>Hm."],
    }))
    await start()
    await turn("Which?")
    await answered()
    expect(errors().at(-1)).toEqual({ code: "upstream", retry_after_ms: null })
  })

  it("sends less of a chat that is longer than the model reads", async () => {
    await start()
    for (const what of ["One.", "Two.", "Three."]) {
      await turn(`${what} ${"word ".repeat(200)}`)
      await heardOut()
    }
    const before = lastAsked().length
    fake.answers = [
      {
        status: 400,
        body: { error: { code: "context_length_exceeded" } },
      },
    ]
    await turn("And now?")
    await heardOut()
    expect(lastAsked().length).toBeLessThan(before)
    expect(lastAsked()[0]!.role).toBe("system")
    expect(lastAsked().at(-1)!.content).toBe("And now?")
    expect(errors()).toEqual([])
  })
})

describe("what is kept", () => {
  it("goes on after a restart, encrypted until the conversation is deleted", async () => {
    await start({ system_prompt: "You are Bo." })
    const { sessionId } = channel()
    await turn("My cat is called Mia.")
    await heardOut()
    const turn_id = newTurnId()
    await turn("Yes.", { turn_id })
    await heardOut()
    const [row] = await db().voiceChat.findMany()
    expect(Buffer.from(row!.sealed).toString("latin1")).not.toContain("Mia")

    forgetChannels()
    const response = await (route.stream.GET as Route)(
      new Request(`${API}/stream?voice_id=${voice}`, {
        headers: phone.headers,
      }),
      { params: Promise.resolve({}) },
    )
    const reader = response.body!.getReader()
    let text = ""
    while (!text.includes("event: snapshot")) {
      text += new TextDecoder().decode((await reader.read()).value)
    }
    expect(text).toContain('"attached":true,"listen_held":true')
    expect(text).toContain('"delivered_through":2')
    expect((await turn("Yes.", { turn_id, n: 2 })).body.route).toBe("duplicate")

    await turn("What is she called?", { session_id: sessionId, n: 3 })
    await heardOut()
    expect(lastAsked()[0]!.content).toContain("You are Bo.")
    expect(lastAsked()[1]!.content).toBe("My cat is called Mia.")
    await reader.cancel()

    const gone = await post(route.remove.POST, {
      conversations: [{ voice_id: voice, session_id: sessionId }],
    })
    expect(gone.body.conversations[0]).toMatchObject({
      session: { session_id: sessionId, result: "deleted" },
      left: [],
    })
    expect(await db().voiceChat.count()).toBe(0)
  })

  it("answers a turn that PCP stopped in the middle of", async () => {
    fake.answers = [() => {}]
    await start()
    await turn("Still there?")
    await vi.waitFor(() => expect(fake.asked).toHaveLength(1))
    endForRestart()
    forgetChannels()
    const open = () =>
      (route.stream.GET as Route)(
        new Request(`${API}/stream?voice_id=${voice}`, {
          headers: phone.headers,
        }),
        { params: Promise.resolve({}) },
      )
    await (await open()).body!.cancel()
    await answered()
    expect(says().map(({ text }) => text)).toEqual(["Fine."])
    expect(CHAT_RESUME_MS).toBeGreaterThan(60_000)
  })

  it("stops with the call, and with the phone's token", async () => {
    let stopped: Promise<void> = Promise.resolve()
    const hang = ({ closed }: { closed: Promise<void> }) => {
      stopped = closed
    }
    fake.answers = [hang, hang]
    await start()
    await turn("Hi.")
    await vi.waitFor(() => expect(fake.asked).toHaveLength(1))
    await post(route.state.POST, { state: "ended", at: "x" })
    await stopped

    await post(route.state.POST, { state: "live", at: "x" })
    await turn("Hi again.")
    await vi.waitFor(() => expect(fake.asked).toHaveLength(2))
    await revokeApiToken(ctx, phone.tokenId)
    await stopped
  })

  it("says the gateway's key is gone, rather than nothing", async () => {
    await start()
    await db().secret.deleteMany()
    await turn("Hi.")
    await answered()
    expect(errors()).toEqual([{ code: "refused", retry_after_ms: null }])
    expect(fake.asked).toEqual([])
  })
})

describe("between chats and sessions", () => {
  let sessions: FakeSessions
  let service: string

  /** A sessions service the phone may use. */
  async function serve(
    options?: Parameters<typeof startFakeSessions>[0],
  ): Promise<string> {
    sessions = await startFakeSessions(options)
    const { id } = await createServer(ctx, {
      name: options ? "Other sessions" : "Sessions",
      url: sessions.url,
      authType: "none",
    })
    // The first look reads the server's tools.
    await (route.providers.GET as Route)(
      new Request(`${API}/x`, { headers: phone.headers }),
      { params: Promise.resolve({}) },
    )
    for (const tool of ["start_session", "send_message", "session_status"]) {
      await setToolAccess(ctx, phone.tokenId, id, tool, "allowed")
    }
    return id
  }

  beforeEach(async () => {
    service = await serve()
  })
  afterEach(() => sessions.close())

  it("goes from a chat to a session and back", async () => {
    await start()
    const chat = channel().sessionId
    fake.answers = [() => {}]
    await turn("Hello.")
    await vi.waitFor(() => expect(fake.asked).toHaveLength(1))

    const moved = await start({
      provider: service,
      repo: "ada/site",
      switch_id: "s1",
      handover: true,
    })
    expect(moved.status).toBe(201)
    expect(channel().chat).toBeNull()
    expect(channel().sessionId).toBe(moved.body.session_id)
    expect(
      sessions.calls.find(({ tool }) => tool === "start_session")?.args.task,
    ).toContain("Hello.")
    expect(await db().voiceChat.findMany()).toMatchObject([{ current: false }])

    const { body } = await turn("Fix it.", {
      session_id: moved.body.session_id,
      provider: service,
    })
    expect(body.route).toBe("message")
    expect(fake.asked).toHaveLength(1)

    await post(route.join.POST, {
      session_id: chat,
      provider: gateway,
      lang: "en",
      expressive: false,
      device_tools: [],
      handover: true,
    })
    await turn("And you?", { session_id: chat })
    await answered()
    expect(lastAsked().at(-1)!.content).toContain("And you?")
    expect(await db().voiceChat.findMany()).toMatchObject([{ current: true }])
  })

  it("stays at the chat where a service starts no session without a repository", async () => {
    await sessions.close()
    service = await serve({ choices: true })
    await start()
    const chat = channel().sessionId
    const refused = await start({ provider: service, switch_id: "s1" })
    expect(refused.body.error).toMatchObject({
      code: "validation",
      field: "repo",
    })
    expect(sessions.calls.map(({ tool }) => tool)).not.toContain(
      "start_session",
    )
    await turn("Still here?", { session_id: chat })
    await answered()
    expect(says().map(({ text }) => text)).toEqual(["Fine."])
  })

  it("goes from a chat to a session without a repository where it can", async () => {
    await sessions.close()
    service = await serve({ choices: true, repoOptional: true })
    await start()
    const moved = await start({ provider: service, switch_id: "s1" })
    expect(moved.status).toBe(201)
    expect(channel().chat).toBeNull()
    const started = sessions.calls.find(({ tool }) => tool === "start_session")
    expect(started?.args).not.toHaveProperty("repo")
    expect(fake.asked).toEqual([])
  })

  it("takes the last words of a chat to another chat, and back", async () => {
    await start()
    const first = channel().sessionId
    fake.answers = [{ pieces: ["Hello Ada."] }]
    await turn("I am Ada.")
    await heardOut()
    const { body } = await start({
      switch_id: "s1",
      model: "big-1",
      handover: true,
    })
    expect(body).toMatchObject({ title: "big-1" })
    expect(body.session_id).not.toBe(first)
    await turn("Who am I?", { session_id: body.session_id })
    await heardOut()
    expect(fake.asked.at(-1)!.model).toBe("big-1")
    expect(lastAsked().slice(1)).toEqual([
      { role: "user", content: "I am Ada." },
      { role: "assistant", content: "Hello Ada." },
      { role: "user", content: "Who am I?" },
    ])

    const back = await post(route.join.POST, {
      session_id: first,
      provider: gateway,
      lang: "en",
      expressive: false,
      device_tools: [],
    })
    expect(back.body).toMatchObject({ session_id: first, title: "small-1" })
    await turn("And here?", { session_id: first })
    await heardOut()
    expect(fake.asked.at(-1)!.model).toBe("small-1")
  })
})

it("refuses a chat where its gateway cannot be used, with the page to mend it", async () => {
  await changeChatGateway(ctx, gateway, { name: "Models", defaultModel: "" })
  expect((await start()).body.error).toMatchObject({ code: "validation" })
  await db().secret.deleteMany()
  expect((await start({ model: "x" })).body.error).toMatchObject({
    code: "needs_owner",
    url: expect.stringMatching(/\/settings\/voice$/),
  })
})
