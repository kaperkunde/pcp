import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { buildGatewayServer } from "../gateway"
import { readRequestLog } from "../request-log"
import { createSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  deviceChannel,
  type Channel,
  forgetChannels,
  openStream,
  reportSay,
  sayKept,
} from "./channel"
import { addChatGateway, removeChatGateway } from "./chat-config"
import { type FakePhone, signInPhone } from "./fake-phone"
import { newTurnId } from "./ids"
import { lineOutcomes, readVerdict } from "./line-check"
import { changeLineBars, chooseLineModel } from "./line-config"
import { forgetVoiceLink } from "./link"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/client"

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

/** What the model writes, or how it fails to; what it was asked. */
let model: (signal: AbortSignal) => Promise<string>
const asked: string[] = []
vi.mock("./chat-client", async (original) => ({
  ...(await original<typeof import("./chat-client")>()),
  askModel: async function* ({
    messages,
    signal,
  }: {
    messages: Array<{ content: string }>
    signal: AbortSignal
  }) {
    asked.push(messages.at(-1)!.content)
    yield await model(signal)
  },
}))

const turnsRoute =
  await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route")
const helloRoute = await import("@/app/api/voice/v1/hello/route")

const API = "https://alice.pcp.gg/api/voice/v1"
const VOICE = `vc_${"c".repeat(26)}`
const LINE = "The parcel comes on Tuesday at nine, and Anna can sign for it."

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let client: Client
let channel: Channel
let gatewayId: string
let n: number
let events: Array<{ event: string; data: Record<string, unknown> }>

beforeEach(async () => {
  asked.length = 0
  n = 0
  events = []
  model = async () => "KEEP 95"
  forgetVoiceLink()
  forgetChannels()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: true })
  const secret = await createSecret(ctx, { name: "Key", value: "sk-abcdefgh" })
  gatewayId = (await addChatGateway(ctx, { kind: "orq", secretId: secret.id }))
    .id
  await chooseLineModel(ctx, { gatewayId, model: "fast" })

  const { token } = await createApiToken(ctx, {
    name: "Session",
    allowAllServers: true,
  })
  const server = buildGatewayServer(
    { ...(await resolveApiToken(token))!, publicUrl: "https://pcp.test" },
    [],
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  client = new Client({ name: "session", version: "1" })
  await client.connect(clientSide)
  channel = deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
  openStream(
    channel,
    {
      send: (event, data) =>
        void events.push({ event, data: data as Record<string, unknown> }),
      close: () => {},
    },
    null,
    { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false },
  )
})

afterEach(async () => {
  vi.useRealTimers()
  await client.close()
  forgetVoiceLink()
  forgetChannels()
  await cleanup()
})

const call = async (tool: string, args: object) =>
  (
    (await client.callTool({
      name: tool === "listen" ? "execute_read" : "execute_write",
      arguments: { tool, arguments: { voice_id: VOICE, ...args } },
    })) as unknown as { structuredContent: Record<string, unknown> }
  ).structuredContent
const speak = (text: string, over: object = {}) =>
  call("speak", { text, ...over })
const listen = () => call("listen", { timeout_seconds: 1 })

const say = async (heard: string, over: object = {}) => {
  const body = {
    turn_id: newTurnId(),
    n: ++n,
    at: new Date().toISOString(),
    lang: "en",
    heard,
    typed: false,
    go_ahead: false,
    local: [],
    handled_locally: false,
    interrupted: null,
    answer_to: null,
    option_id: null,
    session_id: null,
    session_attached: false,
    ...over,
  }
  const response = await turnsRoute.POST(
    new Request(`${API}/conversations/${VOICE}/turns`, {
      method: "POST",
      headers: phone.headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ voice_id: VOICE }) },
  )
  expect(response.status).toBe(200)
}

const of = (event: string) =>
  events.filter((each) => each.event === event).map(({ data }) => data)
const spoken = () => of("say").map(({ text }) => text)

describe("an answer written before the owner said more", () => {
  it("is said all the same where it still fits, with their words", async () => {
    await say("When does the parcel come?")
    await listen()
    await say("Just now.")
    const answer = await speak(LINE)

    expect(spoken()).toEqual([LINE])
    expect(of("say")[0]).toMatchObject({ knows_turn: 2 })
    expect(answer).toMatchObject({
      say_id: expect.any(String),
      turns: [{ heard: "Just now." }],
      still_spoken: expect.stringContaining("[voice 2]"),
      reply_due: null,
    })
    expect(answer.not_spoken).toBeUndefined()
    expect(asked[0]).toContain("When does the parcel come?")
    expect(asked[0]).toContain(LINE)
    expect(asked[0]).toContain('Then the person said: "Just now."')
  })

  it.each([
    ["trimmed", "TRIM 90: The parcel comes on Tuesday at nine."],
    ["adapted", "ADAPT 90: Yes, the parcel comes on Tuesday at nine."],
  ])("is said in its new words when it is %s", async (outcome, written) => {
    model = async () => written
    await say("Anna is away by the way.")
    const answer = await speak(LINE)
    const text = written.split(": ")[1]

    expect(spoken()).toEqual([text])
    expect(answer.still_spoken).toContain(text)
    expect(of("line_check")).toMatchObject([
      { turn: 1, outcome, certainty: 0.9, bar: 0.8, was: LINE, now: text },
    ])
  })

  it("goes back, and is not said later, when their words change it", async () => {
    model = async () => "DROP 97"
    await say("Never mind the parcel, call Anna.")
    const answer = await speak(LINE)
    sayKept(channel)

    expect(spoken()).toEqual([])
    expect(answer).toMatchObject({ say_id: null, turns: [{ n: 1 }] })
    expect(answer.not_spoken).toContain("change what this line answers")
    expect(answer.not_spoken).not.toContain("seconds")
  })

  it.each([
    ["is not certain", async () => "KEEP 60"],
    ["adds a fact", async () => "ADAPT 99: The parcel comes Friday at ten."],
    ["writes something else", async () => "Sure, happy to help!"],
    ["fails", () => Promise.reject(new Error("down"))],
    [
      "is late",
      (signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("late"))),
        ),
    ],
  ])("goes back and is kept as ever when the model %s", async (_why, how) => {
    model = how
    await say("And Friday?")
    const answer = await speak(LINE)
    expect(spoken()).toEqual([])
    expect(answer).toMatchObject({ say_id: null, turns: [{ n: 1 }] })
    expect(answer.not_spoken).toContain("seconds")
    sayKept(channel)
    expect(spoken()).toEqual([LINE])
  })

  it("goes back when they say yet more while it is checked", async () => {
    model = async () => {
      await say("No, stop that.")
      return "KEEP 99"
    }
    await say("Just now.")
    const answer = await speak(LINE)
    expect(spoken()).toEqual([])
    expect(answer.turns).toMatchObject([{ n: 1 }, { n: 2 }])
  })

  it("has their words named once where a listen took them meanwhile", async () => {
    model = async () => {
      expect((await listen()).turns).toMatchObject([{ n: 1 }])
      return "KEEP 99"
    }
    await say("Just now.")
    const answer = await speak(LINE)
    expect(answer.turns).toEqual([])
    expect(answer.still_spoken).toContain("[voice 1]")
    expect(spoken()).toEqual([LINE])
  })

  it("asks nobody for what is no answer, or where no model is chosen", async () => {
    await say("Just now.")
    await speak("I'll look for it.", { working: true })
    await say("Yes", { answer_to: "say_000000000000" })
    await speak(LINE)
    await chooseLineModel(ctx, { gatewayId: "", model: "" })
    await say("And Friday?")
    await speak(LINE)
    await chooseLineModel(ctx, { gatewayId, model: "fast" })
    await removeChatGateway(ctx, gatewayId)
    await say("And Saturday?")
    await speak(LINE)
    expect(asked).toEqual([])
    expect(spoken()).toEqual([])
    expect(await lineOutcomes(ctx)).toEqual({})
  })
})

describe("an answer on its way to the phone when they said more", () => {
  const sent = async () => {
    await speak(LINE)
    return of("say")[0]!.say_id
  }

  it("is sent anew where it still fits, and the turn tells of it", async () => {
    const first = await sent()
    await say("Just now.")
    expect(of("say_cancel")).toMatchObject([{ say_ids: [first] }])
    expect(spoken()).toEqual([LINE, LINE])
    expect(of("say")[1]).toMatchObject({ knows_turn: 1 })

    const heard = await listen()
    expect(heard.turns).toMatchObject([
      { still_said: [{ text: expect.any(String), how: "kept" }] },
    ])
    expect(heard.reply_due).toBeNull()
    expect(channel.kept).toBeNull()
  })

  it("is one line of the two that waited, when they are cut", async () => {
    model = async () => "TRIM 92: The parcel comes on Tuesday."
    await sent()
    await speak("Shall I tell her?")
    await say("Anna is away.")
    expect(spoken().slice(2)).toEqual(["The parcel comes on Tuesday."])
    expect((await listen()).turns).toMatchObject([
      {
        still_said: [{ text: "The parcel comes on Tuesday.", how: "trimmed" }],
      },
    ])
  })

  it("is taken back for good when their words change it", async () => {
    model = async () => "DROP 95"
    await sent()
    await say("Stop, something else.")
    expect(channel.kept).toBeNull()
    expect((await listen()).turns).toMatchObject([
      { not_said: [expect.any(String)] },
    ])
  })

  it("is left alone where it began while it was checked", async () => {
    const first = (await sent()) as string
    model = async () => {
      reportSay(channel, first, "started")
      return "KEEP 99"
    }
    await say("Just now.")
    expect(of("say_cancel")).toEqual([])
    expect(spoken()).toEqual([LINE])
  })
})

describe("what the phone is certain of", () => {
  const keep = (certainty: number) => ({
    waiting: { verdict: "keep", certainty },
  })

  it("decides without the model from the owner's bar on", async () => {
    await speak(LINE)
    await say("Just now.", keep(0.97))
    expect(of("say_cancel")).toEqual([])
    await speak("And Anna knows.")
    expect(spoken()).toEqual([LINE, "And Anna knows."])
    expect(asked).toEqual([])

    await say("Right now.", keep(0.9))
    expect(asked).toHaveLength(1)
    await changeLineBars(ctx, { phoneBar: 0.85 }, "owner")
    await say("Right now.", keep(0.9))
    expect(asked).toHaveLength(1)
  })

  it("never outweighs an answer to a question, and costs no turn", async () => {
    await say("Yes", { ...keep(1), answer_to: "say_000000000000" })
    await speak(LINE)
    expect(spoken()).toEqual([])
    await say("Hello", { waiting: { verdict: "odd" } })
  })

  it("spares the model where the words change something", async () => {
    await say("Stop.", { waiting: { verdict: "drop", certainty: 0.99 } })
    await speak(LINE)
    expect(spoken()).toEqual([])
    expect(asked).toEqual([])
  })

  it("has its bar from hello", async () => {
    const hello = await helloRoute.GET(
      new Request(`${API}/hello`, { headers: phone.headers }),
      { params: Promise.resolve({}) },
    )
    expect(await hello.json()).toMatchObject({
      waiting_lines: { phone_bar: 0.95, checked: true },
    })
  })
})

it("logs how each check went, and none of the words", async () => {
  await say("Just now.")
  await speak(LINE)
  await vi.waitFor(async () =>
    expect(await lineOutcomes(ctx)).toEqual({ kept: 1 }),
  )
  const log = JSON.stringify(await readRequestLog(ctx))
  expect(log).not.toContain("parcel")
  expect(log).not.toContain("Just now")
})

describe("what the model writes", () => {
  it.each([
    ["keep 88%", "kept"],
    ["**DROP** 90", "dropped"],
    ["KEEP", "unsure"],
    ["TRIM 95: Anna can sign, and the parcel comes.", "unsure"],
    ["TRIM 95:", "unsure"],
    ["ADAPT 95: Anna can sign for it on Tuesday at nine.", "adapted"],
    ["ADAPT 95: Peter can sign for it on Tuesday at nine.", "unsure"],
    ["ADAPT 95: The parcel comes on Tuesday at 10.", "unsure"],
    ["ADAPT 95: The parcel comes on Tuesday, see https://x.test/a", "unsure"],
  ])("%s comes to %s", (written, outcome) => {
    expect(readVerdict(written, LINE, 0.8).verdict.outcome).toBe(outcome)
  })

  it.each([
    ["TRIM 95: The shop is open on Monday.", "unsure"],
    ["TRIM 95: Anna has the key.", "trimmed"],
    ["ADAPT 95: So Anna has the key, and the shop is open.", "unsure"],
    [
      "ADAPT 95: Yes, the shop isn't open on Monday, and Anna has the key.",
      "unsure",
    ],
    ["ADAPT 95: Well, the shop is not open on Monday.", "adapted"],
  ])("keeps a not: %s", (written, outcome) => {
    const line = "The shop is not open on Monday. Anna has the key."
    expect(readVerdict(written, line, 0.8).verdict.outcome).toBe(outcome)
  })
})
