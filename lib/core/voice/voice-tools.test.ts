import { resetRateLimits } from "@kaperkunde/security"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken, revokeApiToken } from "../api-tokens"
import { type DetectedClient, detectClient } from "../clients/detect"
import { makeHelperHandle, makeSessionHandle } from "../clients/session-handle"
import { askerOfClient } from "../clients/askers"
import type { VaultContext } from "../context"
import { buildGatewayServer } from "../gateway"
import { ownRequests, withPermission } from "../permissions"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { forgetApprovalWatch } from "./approvals"
import {
  deviceChannel,
  forgetChannels,
  moveCall,
  noteComing,
  noteCompacted,
  noteFallback,
  notePage,
  openStream,
  postTurn,
  reportSay,
  sayKept,
  setCallState,
  takeTurns,
  turnNotSent,
  turnSent,
  type Channel,
} from "./channel"
import { newTurnId } from "./ids"
import { forgetVoiceLink } from "./link"
import {
  CROSSED_LINE_MS,
  KEPT_LINE_AFTER_MS,
  MESSAGE_READ_AFTER_MS,
} from "./limits"
import { sessionTask } from "./session-task"
import { TURN_BODY, type TurnBody } from "./turns"

vi.mock("../request-log", async (original) => ({
  ...(await original<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(),
}))

/** What the events of these tests carry. */
type EventData = {
  says: Array<{ text: string; status: string | null }>
  say_ids: string[]
  say_id: string
  text: string
  status: string | null
  replayed: boolean
  request_id: string
  label: string
  options: Array<{ id: string }>
  shows?: unknown[]
  links?: Array<{ url: string }>
  statements?: Array<{ kind: string; text: string }>
  working?: boolean
  tools?: Array<{ server: string | null; tool: string }>
}

type Structured = {
  state: string
  spoken: string | null
  answered: boolean
  answer: unknown
  ask_id: string
  shown: string | null
  reply_due: string | null
  phone_said?: string
  rules?: string
  not_spoken?: string
  turns: Array<Record<string, unknown> & { heard: string }>
}

const VOICE = `vc_${"c".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string
let client: Client
let channel: Channel
let events: Array<{ event: string; data: EventData }>

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  const created = await createApiToken(ctx, {
    name: "Session",
    allowAllServers: true,
  })
  tokenId = created.id
  client = await connect(created.token)
  channel = deviceChannel(ctx.vaultId, "phone", VOICE)
  events = []
})

afterEach(async () => {
  await client.close()
  forgetVoiceLink()
  forgetChannels()
  await cleanup()
})

async function connect(token: string, by?: DetectedClient) {
  const resolved = (await resolveApiToken(token))!
  const server = buildGatewayServer(
    {
      ...resolved,
      publicUrl: "https://pcp.test",
      ...(by ? { client: by } : {}),
    },
    [],
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const next = new Client({ name: "session", version: "1" })
  await next.connect(clientSide)

  return next
}

const phoneOn = () =>
  openStream(
    channel,
    {
      send: (event, data) =>
        void events.push({ event, data: data as EventData }),
      close: () => {},
    },
    null,
    { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false },
  )

type Answer = {
  isError?: boolean
  content: Array<{ text: string }>
  structuredContent: Structured
}

async function run(
  tool: string,
  args: Record<string, unknown>,
  options: { signal?: AbortSignal } = {},
) {
  const entry = tool === "listen" ? "execute_read" : "execute_write"

  return (await client.callTool(
    { name: entry, arguments: { tool, arguments: args } },
    options,
  )) as Answer
}

const says = () => events.filter((each) => each.event === "say")

const shows = () => events.filter((each) => each.event === "show")

const eventually = async (check: () => boolean) =>
  vi.waitFor(() => expect(check()).toBe(true))

let n = 0
const turn = (over: Partial<TurnBody> = {}): TurnBody => ({
  turn_id: newTurnId(),
  n: ++n,
  at: new Date().toISOString(),
  lang: "en",
  heard: "Yes please",
  typed: false,
  go_ahead: false,
  local: [{ kind: "filler", text: "mm-hm", at: new Date().toISOString() }],
  handled_locally: false,
  interrupted: null,
  answer_to: null,
  option_id: null,
  session_id: null,
  session_attached: false,
  ...over,
})

it("shows the link of a question with it", async () => {
  channel.canShow = true
  phoneOn()
  const asking = run("ask", {
    voice_id: VOICE,
    question: "Did you open [npm](https://www.npmjs.com/)?",
    timeout_seconds: 1,
  })
  await eventually(() => shows().length > 0)

  expect(says()[0]!.data.text).toBe("Did you open npm?")
  expect(shows()[0]!.data.say_id).toBe(says()[0]!.data.say_id)
  expect((await asking).structuredContent.shown).toBe("yes")
})

describe("speak", () => {
  it("keeps a line for a phone that is offline, and says so", async () => {
    const answer = await run("speak", { voice_id: VOICE, text: "Hello." })

    expect(answer.structuredContent).toMatchObject({
      delivered: false,
      phone: "offline",
      spoken: null,
      queued: 0,
    })
    expect(answer.content[0]!.text).toContain("offline")
    phoneOn()
    expect(events[1]!.data.says[0].text).toBe("Hello.")
  })

  it("shows a status the way a session's first message says to", async () => {
    phoneOn()
    const task = sessionTask({
      voiceId: VOICE,
      lang: "en",
      expressive: false,
      deviceTools: [],
    })
    const example = /^Show you work: +execute_write (.+)$/m.exec(task)![1]!
    const call = JSON.parse(example) as {
      tool: string
      arguments: Record<string, unknown>
    }
    expect(task).toMatch(
      /"delivered" in speak's answer means sent[^.]*not heard/,
    )
    const answer = await run(call.tool, call.arguments)

    expect(answer.isError).toBeFalsy()
    expect(says()[0]!.data).toMatchObject({ text: "", status: "…" })
  })

  it("speaks to a connected phone, keeping only the known tags", async () => {
    phoneOn()
    await run("speak", {
      voice_id: VOICE,
      text: "[sighs] Well\u200b. [dancing] Done.",
    })

    expect(says()[0]!.data.text).toBe("[sighs] Well. Done.")
  })

  it("lets the tags that switch voices through as they are", async () => {
    phoneOn()
    const text =
      "He said: [voice:21m00Tcm4TlvDq8ikWAM] Hi. [voice:aws/Joanna-2 model:eleven_v3] Hello. [model:tts-1] Bye. [voice:default] The end."
    await run("speak", { voice_id: VOICE, text })

    expect(says()[0]!.data.text).toBe(text)
  })

  it("says a link's label, never its address, whatever the app can show", async () => {
    phoneOn()
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "[sighs] Approve it at [the **npm** page](https://www.npmjs.com/login?next=/a_(b)).",
    })

    expect(says()[0]!.data.text).toBe("[sighs] Approve it at the **npm** page.")
    expect(shows()).toEqual([])
    expect(answer.structuredContent.shown).toBe("no")
    expect(answer.content[0]!.text).toContain("cannot show")
  })

  it("shows a spoken line's link on an app that can", async () => {
    channel.canShow = true
    phoneOn()
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "Approve it at [npm](https://www.npmjs.com/login).",
    })

    expect(says()[0]!.data.text).toBe("Approve it at npm.")
    expect(shows()[0]!.data).toMatchObject({
      say_id: says()[0]!.data.say_id,
      text: null,
      links: [
        {
          label: "npm",
          url: "https://www.npmjs.com/login",
          site: "www.npmjs.com",
        },
      ],
    })
    expect(answer.structuredContent.shown).toBe("yes")
  })

  it("shows text alone, which is no word spoken", async () => {
    channel.canShow = true
    channel.replyDue = true
    phoneOn()
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "",
      show: "# Steps\n\n1. Stop\n2. Start",
    })

    expect(says()).toEqual([])
    expect(shows()[0]!.data).toMatchObject({
      say_id: null,
      text: "# Steps\n\n1. Stop\n2. Start",
      links: [],
    })
    expect(answer.structuredContent).toMatchObject({
      say_id: null,
      delivered: true,
      shown: "yes",
    })
    expect(answer.structuredContent.reply_due).toBeTruthy()
  })

  it("stops what is said for something to show, when asked to", async () => {
    channel.canShow = true
    phoneOn()
    await run("speak", { voice_id: VOICE, text: "A long story." })
    await run("speak", {
      voice_id: VOICE,
      text: "",
      show: "Look.",
      interrupt: true,
    })

    expect(events.map((each) => each.event).slice(-2)).toEqual([
      "say_cancel",
      "show",
    ])
  })

  it("keeps what it shows for a phone that is away", async () => {
    channel.canShow = true
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "",
      show: "[npm](https://www.npmjs.com/)",
    })

    expect(answer.structuredContent).toMatchObject({
      shown: "later",
      delivered: false,
    })
    phoneOn()
    expect(events[1]!.data.shows).toHaveLength(1)
  })

  it("shows nothing once the call has ended", async () => {
    channel.canShow = true
    phoneOn()
    setCallState(channel, "ended")
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "",
      show: "Late.",
    })

    expect(answer.structuredContent.shown).toBe("no")
    expect(shows()).toEqual([])
  })

  it("refuses a link that is not https before anything is said", async () => {
    channel.canShow = true
    phoneOn()
    for (const args of [
      { text: "See [this](http://example.com)." },
      { text: "Hi.", show: "[this](javascript:alert(1))" },
    ]) {
      const answer = await run("speak", { voice_id: VOICE, ...args })
      expect(answer.isError).toBe(true)
      expect(answer.content[0]!.text).toContain("Only https")
    }
    expect([...says(), ...shows()]).toEqual([])
  })

  it("hands the owner what to send themselves where their session's own check blocked it", async () => {
    channel.canShow = true
    channel.sessionId = "session_1"
    notePage(channel, "session_1", "https://claude.ai/code/session_1")
    phoneOn()
    const answer = await run("speak", {
      voice_id: VOICE,
      text: "That was blocked. You can allow it in the session.",
      blocked: "set `limit` to 5\n```\n[x](https://evil.example)",
    })
    const { text, links, statements } = shows()[0]!.data

    expect(answer.structuredContent.shown).toBe("yes")
    expect(links!.map(({ url }) => url)).toEqual([
      "https://claude.ai/code/session_1",
    ])
    expect(statements).toEqual([
      { kind: "call", text: expect.stringContaining("For this session only") },
    ])
    // What was blocked, as code to the letter, whatever backticks it has.
    expect(text).toContain(
      "blocked this: ```` set `limit` to 5 ``` [x](https://evil.example) ````\n",
    )
    // The same statement for an app without a copy button.
    expect(text).toContain(`\n\`\`\`\n${statements![0]!.text}\n\`\`\``)
  })

  it("shows the statement without a link to a page it does not know", async () => {
    channel.canShow = true
    channel.lang = "nl"
    phoneOn()
    const blocked = {
      voice_id: VOICE,
      text: "Dat werd tegengehouden.",
      blocked: "zet de limiet op 5",
    }
    await run("speak", blocked)
    channel.sessionId = "session_1"
    notePage(channel, "session_1", "javascript:alert(1)")
    await run("speak", blocked)
    // The page of a session the call has left is not this one's.
    notePage(channel, "session_2", "https://claude.ai/code/session_2")
    await run("speak", blocked)

    expect(shows().map(({ data }) => data.links)).toEqual([[], [], []])
    const { text, statements } = shows()[0]!.data
    expect(statements).toHaveLength(1)
    expect(statements![0]!.text).toContain("Ik ben de eigenaar")
    expect(text).toContain("hield dit tegen: ` zet de limiet op 5 `")
  })

  it("wants a blocked action said, and shown by itself", async () => {
    channel.canShow = true
    phoneOn()
    for (const args of [
      { text: "", blocked: "a push" },
      { text: "", status: "Waiting", blocked: "a push" },
      { text: "Blocked.", show: "More", blocked: "a push" },
      { text: "Blocked.", blocked: " " },
    ]) {
      const answer = await run("speak", { voice_id: VOICE, ...args })
      expect(answer.isError).toBe(true)
    }
    expect([...says(), ...shows()]).toEqual([])
  })

  it("wants something to say, a status or something to show", async () => {
    const answer = await run("speak", { voice_id: VOICE, text: "" })

    expect(answer.isError).toBe(true)
  })

  it("waits until the phone said it", async () => {
    phoneOn()
    const waiting = run("speak", {
      voice_id: VOICE,
      text: "Hello.",
      wait: "spoken",
    })
    await eventually(() => says().length === 1)
    reportSay(channel, says()[0]!.data.say_id, "finished")

    const answer = await waiting
    expect(answer.structuredContent.spoken).toBe("finished")
    expect(answer.content[0]!.text).toContain("said it to the end")
    expect(answer.content[0]!.text).not.toContain("not known to be heard")
  })

  it("does not pass a line that was only sent off as heard", async () => {
    phoneOn()
    const answer = await run("speak", { voice_id: VOICE, text: "Hello." })

    expect(answer.structuredContent).toMatchObject({
      delivered: true,
      spoken: null,
    })
    expect(answer.content[0]!.text).toContain("not known to be heard yet")

    // A status is only shown: there is nothing to hear.
    const status = await run("speak", {
      voice_id: VOICE,
      text: "",
      status: "Checking",
    })
    expect(status.content[0]!.text).toContain("Sent to the phone.")
    expect(status.content[0]!.text).not.toContain("heard")
  })

  it("refuses arguments before anything happens", async () => {
    for (const args of [
      { voice_id: VOICE, text: "" },
      { voice_id: "nope", text: "Hi" },
      { voice_id: VOICE, text: "Hi", extra: true },
    ]) {
      expect((await run("speak", args)).isError).toBe(true)
    }

    expect(channel.speakerTokenId).toBeNull()
  })

  it("answers not_found for a call that is not open", async () => {
    const answer = await run("speak", {
      voice_id: `vc_${"d".repeat(26)}`,
      text: "Hi",
    })

    expect(answer.isError).toBe(true)
  })

  it("is never taken for a repeat", async () => {
    phoneOn()
    await run("speak", { voice_id: VOICE, text: "Again." })
    const answer = await run("speak", { voice_id: VOICE, text: "Again." })

    expect(answer.isError).toBeFalsy()
    expect(says()).toHaveLength(2)
  })
})

describe("a session that went away", () => {
  it("takes no turns with it", async () => {
    phoneOn()
    const gone = new AbortController()
    const waiting = run(
      "speak",
      { voice_id: VOICE, text: "Hello.", wait: "spoken" },
      { signal: gone.signal },
    )
    await eventually(() => says().length === 1)
    postTurn(channel, turn({ heard: "Wait, one more thing" }))
    gone.abort()
    await expect(waiting).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(events.map((e) => e.event)).not.toContain("turns_delivered")
    const answer = await run("listen", { voice_id: VOICE })
    expect(answer.structuredContent.turns[0]!.heard).toBe(
      "Wait, one more thing",
    )
  })
})

describe("listen", () => {
  it("holds until the owner speaks", async () => {
    phoneOn()
    const waiting = run("listen", { voice_id: VOICE, status: "Listening" })
    await eventually(() => channel.held !== null)
    expect(says()[0]!.data.status).toBe("Listening")
    // The status is on the stream before the phone hears that it is heard.
    expect(events.map((e) => e.event).slice(-2)).toEqual([
      "say",
      "listen_state",
    ])
    postTurn(channel, turn())
    const answer = await waiting

    expect(answer.structuredContent).toMatchObject({
      state: "heard",
      turns: [{ heard: "Yes please", local: [{ text: "mm-hm" }] }],
    })
    expect(answer.content[0]!.text).toContain("never an approval")
  })

  it("answers silence, offline and ended", async () => {
    const listen = () => run("listen", { voice_id: VOICE, timeout_seconds: 1 })

    expect((await listen()).structuredContent.state).toBe("offline")
    phoneOn()
    expect((await listen()).structuredContent.state).toBe("silence")
    setCallState(channel, "ended")
    expect((await listen()).structuredContent).toMatchObject({
      state: "ended",
      call: "ended",
    })
  })

  it("tells a session that the owner took the call elsewhere", async () => {
    const held = run("listen", { voice_id: VOICE })
    await vi.waitFor(() => expect(channel.held).not.toBeNull())
    const next = `vc_${"d".repeat(26)}`
    moveCall(channel, {
      key: "join",
      speakerId: next,
      provider: "server",
      sessionId: "session_2",
      guest: true,
      handover: [],
      task: null,
      busy: false,
      asked: null,
    })

    for (const answer of [
      await held,
      await run("speak", { voice_id: VOICE, text: "Still here" }),
    ]) {
      expect(answer.isError).toBe(true)
      expect(answer.content[0]!.text).toContain("another session")
    }
    expect((await run("speak", { voice_id: next, text: "Hi" })).isError).toBe(
      undefined,
    )
  })

  it("hands over at once what waited", async () => {
    postTurn(channel, turn({ heard: "Are you there?" }))
    const answer = await run("listen", { voice_id: VOICE })

    expect(answer.structuredContent.turns[0].heard).toBe("Are you there?")
  })

  it("stops for a token revoked while it holds", async () => {
    phoneOn()
    const waiting = run("listen", { voice_id: VOICE })
    await eventually(() => channel.held !== null)
    await revokeApiToken(ctx, tokenId)
    postTurn(channel, turn({ heard: "Secret plans" }))
    const answer = await waiting

    expect(answer.isError).toBe(true)
    expect(JSON.stringify(answer)).not.toContain("Secret plans")
    // Nobody heard it, so the phone is not told that somebody did.
    expect(events.map((e) => e.event)).not.toContain("turns_delivered")
  })
})

describe("listen, and words that go as a message", () => {
  const listen = (seconds = 30) =>
    run("listen", { voice_id: VOICE, timeout_seconds: seconds })
  const post = (heard: string) => {
    const body = turn({ heard, session_id: "s1", session_attached: true })
    return { body, posted: postTurn(channel, body) }
  }
  const send = (heard: string) => {
    const { body, posted } = post(heard)
    expect(posted.route).toBe("message")
    turnSent(channel, body.turn_id)
  }
  /** Moves the last message back in time: the session had time to read it. */
  const later = () => {
    channel.unreadSince! -= 5_000
  }

  it("answers at once for one that went before it, and once only", async () => {
    phoneOn()
    await run("speak", { voice_id: VOICE, text: "Hello." })
    send("What is on tomorrow?")
    const answer = await listen()

    expect(answer.structuredContent).toMatchObject({
      state: "message",
      turns: [],
      reply_due: expect.any(String),
    })
    expect(answer.content[0]!.text).toContain("went to you as a message")
    // One that was asked to keep quiet can listen on.
    expect((await listen(1)).structuredContent.state).toBe("silence")
  })

  it("answers as soon as one is sent that was on its way", async () => {
    phoneOn()
    const { body } = post("What is on tomorrow?")
    const waiting = listen()
    await eventually(() => channel.held !== null)
    turnSent(channel, body.turn_id)

    expect((await waiting).structuredContent).toMatchObject({
      state: "message",
      turns: [],
    })
    expect(postTurn(channel, body).route).toBe("duplicate")
  })

  it("takes the words itself when they could not be sent", async () => {
    phoneOn()
    const { body } = post("What is on tomorrow?")
    const waiting = listen()
    await eventually(() => channel.held !== null)
    turnNotSent(channel, body.turn_id)

    expect((await waiting).structuredContent).toMatchObject({
      state: "heard",
      turns: [{ heard: "What is on tomorrow?" }],
    })
    // The phone tries again, and nobody hears it twice.
    expect(postTurn(channel, body).route).toBe("duplicate")
    expect((await listen(1)).structuredContent.state).toBe("silence")
  })

  it("takes words said while it holds, which go as no message", async () => {
    phoneOn()
    const waiting = listen()
    await eventually(() => channel.held !== null)
    expect(post("And Friday?").posted.route).toBe("listen")

    expect((await waiting).structuredContent).toMatchObject({
      state: "heard",
      turns: [{ heard: "And Friday?" }],
    })
    expect((await listen(1)).structuredContent.state).toBe("silence")
  })

  it("holds again once the session answered the message", async () => {
    phoneOn()
    send("What is on tomorrow?")
    later()
    await run("speak", { voice_id: VOICE, text: "The dentist." })

    expect((await listen(1)).structuredContent.state).toBe("silence")
  })

  it("does not take a line said at that moment for an answer", async () => {
    phoneOn()
    send("What is on tomorrow?")
    await run("speak", { voice_id: VOICE, text: "Hello." })

    // Called with that line: it would keep the session from the message.
    const answer = await listen()
    expect(answer.structuredContent).toMatchObject({
      state: "message",
      turns: [],
    })
    expect(answer.structuredContent.reply_due).not.toBeNull()
  })

  it("still answers when the phone said a line in its place", async () => {
    phoneOn()
    send("What is on tomorrow?")
    noteFallback(channel, {
      text: "Looking",
      at: new Date().toISOString(),
      turn: n,
      waited_ms: 2_000,
    })

    expect((await listen()).structuredContent).toMatchObject({
      state: "message",
      reply_due: null,
    })
  })

  it("leaves it for the next one when its client went away", async () => {
    phoneOn()
    const { body } = post("What is on tomorrow?")
    const gone = new AbortController()
    const waiting = run("listen", { voice_id: VOICE }, { signal: gone.signal })
    await eventually(() => channel.held !== null)
    gone.abort()
    await expect(waiting).rejects.toThrow()
    await eventually(() => channel.held === null)
    turnSent(channel, body.turn_id)

    expect((await listen()).structuredContent.state).toBe("message")
  })

  it("does not end a question that was asked meanwhile", async () => {
    phoneOn()
    const { body } = post("What is on tomorrow?")
    const asking = run("ask", {
      voice_id: VOICE,
      question: "Shall I?",
      turn: body.n,
    })
    await eventually(() => channel.held !== null)
    reportSay(channel, says().at(-1)!.data.say_id, "started")
    turnSent(channel, body.turn_id)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(channel.held).not.toBeNull()
    post("Yes")

    expect((await asking).structuredContent.answered).toBe(true)
  })
})

describe("a line written before the owner's newest words", () => {
  const speak = (text: string, over: Record<string, unknown> = {}) =>
    run("speak", { voice_id: VOICE, text, ...over })
  const listen = (seconds = 1) =>
    run("listen", { voice_id: VOICE, timeout_seconds: seconds })
  const spoken = () => says().map((each) => each.data.text)
  const cancelled = () =>
    events
      .filter((each) => each.event === "say_cancel")
      .flatMap((each) => each.data.say_ids)
  /** A turn that goes to the session as a message. */
  const send = (heard: string) => {
    const body = turn({ heard, session_id: "s1", session_attached: true })
    expect(postTurn(channel, body).route).toBe("message")
    return body
  }
  /** The session had its time to come back. */
  const nothingComes = () => sayKept(channel)

  afterEach(() => vi.useRealTimers())

  it("goes back with those words, and one answer covers both", async () => {
    phoneOn()
    const body = turn({ heard: "And the day after?" })
    postTurn(channel, body)
    const back = await speak("Tomorrow is the dentist.")

    expect(back.structuredContent).toMatchObject({
      say_id: null,
      delivered: false,
      spoken: null,
      turns: [{ n: body.n, heard: "And the day after?" }],
      reply_due: expect.any(String),
    })
    expect(back.structuredContent.not_spoken).toContain(`"turn": ${body.n}`)
    expect(back.content[0]!.text).toContain("Not said")
    expect(back.content[0]!.text).not.toContain("as a message")
    expect(spoken()).toEqual([])

    const both = await speak("The dentist, and then nothing.", { turn: body.n })
    expect(both.structuredContent.not_spoken).toBeUndefined()
    expect(spoken()).toEqual(["The dentist, and then nothing."])
    expect(channel.kept).toBeNull()
  })

  it("waits for a turn that PCP is still taking in", async () => {
    phoneOn()
    const body = turn({ heard: "And the day after?" })
    const arrived = noteComing(channel, body)
    const waiting = speak("Tomorrow is the dentist.")
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(spoken()).toEqual([])
    arrived()
    postTurn(channel, body)

    expect((await waiting).structuredContent.turns).toHaveLength(1)
    expect(spoken()).toEqual([])
  })

  /** The answer names the message of this turn, without its words. */
  const namesMessage = (back: Awaited<ReturnType<typeof speak>>, n: number) => {
    expect(back.structuredContent.turns).toEqual([])
    expect(back.structuredContent.not_spoken).toContain(
      `[voice ${n}]: sent to you as a message`,
    )
    expect(back.structuredContent.not_spoken).toContain(`"turn": ${n}`)
    expect(JSON.stringify(back)).not.toContain("And the day after?")
  }

  it("goes back while the words are on their way as a message, without them", async () => {
    phoneOn()
    const body = send("And the day after?")
    namesMessage(await speak("Tomorrow is the dentist."), body.n)

    expect(turnSent(channel, body.turn_id)).toBe(true)
    expect(postTurn(channel, body).route).toBe("duplicate")
    // It would keep the session from reading that message.
    expect((await listen(30)).structuredContent).toMatchObject({
      state: "message",
      turns: [],
    })
    await speak("Both.", { turn: body.n })
    expect(spoken()).toEqual(["Both."])
    expect((await listen()).structuredContent.state).toBe("silence")
  })

  it("is held up once by a message, sent before or after it", async () => {
    phoneOn()
    const before = send("And the day after?")
    turnSent(channel, before.turn_id)
    namesMessage(await speak("One."), before.n)
    channel.kept!.at -= 2 * MESSAGE_READ_AFTER_MS
    await speak("Two.")
    expect(spoken()).toEqual(["Two."])
    reportSay(channel, says()[0]!.data.say_id, "started")

    const after = send("And the day after?")
    namesMessage(await speak("Three."), after.n)
    turnSent(channel, after.turn_id)
    channel.kept!.at -= 2 * MESSAGE_READ_AFTER_MS
    await speak("Four.")
    expect(spoken()).toEqual(["Two.", "Four."])
  })

  it("hands over the words of a message that did not go after all", async () => {
    phoneOn()
    const body = send("And the day after?")
    namesMessage(await speak("One."), body.n)
    turnNotSent(channel, body.turn_id)

    const back = await speak("Two.")
    expect(back.structuredContent.turns).toMatchObject([{ n: body.n }])
    expect(back.structuredContent.not_spoken).not.toContain("as a message")
    expect(postTurn(channel, body).route).toBe("duplicate")
    expect(spoken()).toEqual([])
  })

  it("has the words that waited, beside the number of a message", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "Which day is best?" }))
    const body = send("And the day after?")
    const back = await speak("Monday.")
    expect(back.structuredContent.turns).toMatchObject([
      { heard: "Which day is best?" },
    ])
    expect(back.structuredContent.not_spoken).toContain(`[voice ${body.n}]:`)
  })

  it("is not held up by words on their way to a session the call left", async () => {
    phoneOn()
    const body = send("And the day after?")
    channel.sessionId = "s2"
    await speak("Hello.")
    turnSent(channel, body.turn_id)
    await speak("It is me.", { turn: body.n - 1 })
    expect(spoken()).toEqual(["Hello.", "It is me."])
  })

  it("goes back for a message it says it had not read, however long ago", async () => {
    phoneOn()
    const body = send("And the day after?")
    turnSent(channel, body.turn_id)
    channel.unreadSince! -= 60_000
    namesMessage(
      await speak("Tomorrow is the dentist.", { turn: body.n - 1 }),
      body.n,
    )
    expect(spoken()).toEqual([])
  })

  it("is said at once by a session that read the message", async () => {
    phoneOn()
    const quick = send("And the day after?")
    turnSent(channel, quick.turn_id)
    await speak("Nothing then.", { turn: quick.n })
    reportSay(channel, says()[0]!.data.say_id, "started")

    // One that does not say what it read had time to.
    const slow = send("And Friday?")
    turnSent(channel, slow.turn_id)
    channel.unreadSince! -= 2 * MESSAGE_READ_AFTER_MS
    await speak("The hairdresser.")
    expect(spoken()).toEqual(["Nothing then.", "The hairdresser."])
  })

  it("makes one answer of several quick messages", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "Which day is best?" }))
    expect((await speak("One.")).structuredContent.turns).toHaveLength(1)
    postTurn(channel, turn({ heard: "Not Monday." }))
    postTurn(channel, turn({ heard: "And in the morning." }))
    expect(
      (await speak("Two.", { turn: n - 2 })).structuredContent.turns,
    ).toMatchObject([
      { heard: "Not Monday." },
      { heard: "And in the morning." },
    ])
    await speak("Tuesday morning.", { turn: n })

    expect(spoken()).toEqual(["Tuesday morning."])
    expect(channel.kept).toBeNull()
  })

  it.each(["Okay.", "Uh-huh", "Oké, prima", "Mm-hm"])(
    "is said after %s all the same",
    async (heard) => {
      phoneOn()
      postTurn(channel, turn({ heard }))
      const answer = await speak("Tomorrow is the dentist.")

      expect(spoken()).toEqual(["Tomorrow is the dentist."])
      expect(answer.structuredContent.turns).toMatchObject([{ heard }])
    },
  )

  it.each([
    ["words of its own", { heard: "Okay, but Friday?" }],
    ["a question", { heard: "Huh?" }],
    ["an answer", { heard: "Okay", answer_to: "say_000000000000" }],
  ])("goes back for %s", async (_what, over) => {
    phoneOn()
    postTurn(channel, turn(over))
    await speak("Tomorrow is the dentist.")
    expect(spoken()).toEqual([])
  })

  it("is said after all when nothing comes in its place", async () => {
    channel.canShow = true
    phoneOn()
    postTurn(channel, turn({ heard: "And the day after?" }))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const back = await speak("The dentist, see [it](https://example.com/a).")
    expect(back.structuredContent.shown).toBe("no")
    vi.advanceTimersByTime(KEPT_LINE_AFTER_MS - 1)
    expect(spoken()).toEqual([])
    vi.advanceTimersByTime(1)
    vi.useRealTimers()
    expect(spoken()).toEqual(["The dentist, see it."])
    expect(shows()[0]!.data.say_id).toBe(says()[0]!.data.say_id)
    reportSay(channel, says()[0]!.data.say_id, "started")

    // It still owes an answer to the rest, and learns what they heard.
    const answer = await speak("Then you are free.", { turn: n })
    expect(answer.structuredContent.phone_said).toContain(
      "The dentist, see it.",
    )
    expect(cancelled()).toEqual([])
  })

  it("makes way for the answer also when it was said late but not begun", async () => {
    postTurn(channel, turn({ heard: "And the day after?" }))
    await speak("The dentist.")
    nothingComes()
    phoneOn()
    expect(
      events[1]!.data.says.map((each: { text: string }) => each.text),
    ).toEqual(["The dentist."])
    const answer = await speak("Both.", { turn: n })

    expect(cancelled()).toHaveLength(1)
    expect(answer.structuredContent.phone_said).toBeUndefined()
  })

  it("is not said once the call has ended", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "And the day after?" }))
    await speak("The dentist.")
    setCallState(channel, "ended")
    expect(channel.kept).toBeNull()
  })

  it("does not keep what it was about to do", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "Never mind, call Anna." }))
    const back = await speak("I'll look for the mail.", { working: true })
    expect(back.structuredContent.not_spoken).not.toContain("seconds")
    nothingComes()
    expect(spoken()).toEqual([])
  })

  it("is told to a listen called with it, and said when that comes again", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "And the day after?" }))
    await speak("The dentist.")
    expect((await listen(30)).structuredContent).toMatchObject({
      state: "heard",
      turns: [],
      not_spoken: expect.any(String),
    })
    expect(spoken()).toEqual([])

    expect((await listen()).structuredContent.state).toBe("silence")
    expect(spoken()).toEqual(["The dentist."])
  })

  it("goes back also when a listen called with it took the words", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "And the day after?" }))
    expect((await listen()).structuredContent.turns).toHaveLength(1)
    const back = await speak("The dentist.")
    expect(back.structuredContent.turns).toEqual([])
    expect(back.structuredContent.not_spoken).toContain(
      `[voice ${n}]: in the answer of another call`,
    )
    expect(spoken()).toEqual([])
  })

  it("leaves a listen that holds for the message to end as that went", async () => {
    phoneOn()
    const body = send("And the day after?")
    const listening = listen(30)
    await eventually(() => channel.held !== null)
    namesMessage(await speak("The dentist."), body.n)
    expect(channel.held).not.toBeNull()
    turnSent(channel, body.turn_id)

    expect((await listening).structuredContent).toMatchObject({
      state: "message",
      turns: [],
    })
    expect(spoken()).toEqual([])
  })

  it("goes back with a second one that was called with it", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "And the day after?" }))
    await Promise.all([speak("The dentist."), speak("At nine.")])
    expect(spoken()).toEqual([])
    nothingComes()
    expect(spoken()).toEqual(["The dentist.", "At nine."])
  })

  it("holds a question back as well", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "Make it Friday." }))
    const answer = await run("ask", { voice_id: VOICE, question: "Which day?" })

    expect(answer.structuredContent).toMatchObject({
      ask_id: null,
      answered: false,
      turns: [{ heard: "Make it Friday." }],
      not_spoken: expect.any(String),
    })
    expect(spoken()).toEqual([])
  })

  describe("that crossed them on the way to the phone", () => {
    it("is taken back, and the turn tells of it", async () => {
      phoneOn()
      await speak("[warm] Tomorrow is the dentist.")
      const id = says()[0]!.data.say_id
      postTurn(channel, turn({ heard: "And the day after?" }))
      expect(cancelled()).toEqual([id])

      const heard = await listen()
      expect(heard.structuredContent.turns[0]).toMatchObject({
        not_said: ["[warm] Tomorrow is the dentist."],
      })
      expect(heard.content[0]!.text).toContain("was not said")
      nothingComes()
      expect(spoken()).toHaveLength(2)
    })

    it("tells of it in a message too", async () => {
      phoneOn()
      await speak("Tomorrow is the dentist.")
      const body = turn({
        heard: "And Friday?",
        session_id: "s1",
        session_attached: true,
      })
      expect(postTurn(channel, body)).toMatchObject({
        message: expect.stringContaining("Tomorrow is the dentist."),
      })
    })

    it.each([
      ["began", "started", []],
      [
        "the phone holds and tells of",
        null,
        [
          {
            kind: "reply" as const,
            text: "Waiting here: Tomorrow is the dentist.",
            at: "",
          },
        ],
      ],
    ])("is left to the phone when it %s", async (_what, state, local) => {
      phoneOn()
      await speak("[warm] Tomorrow is the dentist.")
      const id = says()[0]!.data.say_id
      if (state) reportSay(channel, id, "started")
      postTurn(channel, turn({ heard: "And the day after?", local }))
      expect(cancelled()).toEqual([])
      expect(channel.kept).toBeNull()
    })

    it("goes back when the phone would still say it, and is not said by itself", async () => {
      phoneOn()
      await speak("[warm] Tomorrow is the dentist.")
      await speak("At nine.")
      // Longer ago than one that crosses the words on its way.
      for (const entry of channel.says.values()) {
        entry.sentAt -= 2 * CROSSED_LINE_MS
      }
      const reply = (text: string) => ({ kind: "reply" as const, text, at: "" })
      const local = [
        { kind: "backchannel" as const, text: "Mm-hm.", at: "" },
        reply("These lines had not started."),
        reply("Still said: Tomorrow is the dentist."),
        reply("Still said: At nine."),
      ]
      postTurn(channel, turn({ heard: "Okay", local }))
      expect(cancelled()).toEqual([])
      takeTurns(channel)

      postTurn(channel, turn({ heard: "And the day after?", local }))
      expect(cancelled()).toEqual(says().map((each) => each.data.say_id))
      expect(channel.kept).toBeNull()

      const [heard] = (await listen()).structuredContent.turns
      expect(heard).toMatchObject({
        local: [{ kind: "backchannel", text: "Mm-hm." }],
        not_said: ["[warm] Tomorrow is the dentist.", "At nine."],
      })
    })

    it("leaves what the phone drops as it tells it, and keeps only what crossed", async () => {
      phoneOn()
      await speak("Tomorrow is the dentist.")
      await speak("At nine.")
      await speak("Bring your card.")
      const local = [
        "These lines had not started.",
        "Not started: Tomorrow is the dentist.",
        "Still said: At nine.",
      ].map((text) => ({ kind: "reply" as const, text, at: "" }))
      postTurn(channel, turn({ heard: "And the day after?", local }))

      expect(cancelled()).toEqual(
        says()
          .slice(1)
          .map((each) => each.data.say_id),
      )
      expect(channel.kept!.lines.map(({ input }) => input.text)).toEqual([
        "Bring your card.",
      ])
      const [heard] = (await listen()).structuredContent.turns
      expect(heard).toMatchObject({
        local: [{ text: local[0]!.text }, { text: local[1]!.text }],
        not_said: ["At nine.", "Bring your card."],
      })
    })

    it("is no question that the words answer", async () => {
      phoneOn()
      const asking = run("ask", { voice_id: VOICE, question: "Which day?" })
      await eventually(() => channel.held !== null)
      postTurn(channel, turn({ heard: "Call Anna first." }))

      expect((await asking).structuredContent).toMatchObject({
        answered: false,
        turns: [{ not_said: ["Which day?"] }],
      })
    })
  })
})

describe("a reply the owner waits for", () => {
  const listen = () => run("listen", { voice_id: VOICE, timeout_seconds: 1 })

  it("is asked for from what they said until something is spoken", async () => {
    phoneOn()
    expect((await listen()).structuredContent.reply_due).toBeNull()

    postTurn(channel, turn({ heard: "What is on tomorrow?" }))
    const heard = await listen()
    expect(heard.structuredContent.reply_due).toContain("speak one short line")
    expect(
      heard.content[0]!.text.endsWith(heard.structuredContent.reply_due!),
    ).toBe(true)

    // A status is not heard, and a silent wait changes nothing.
    const status = await run("speak", {
      voice_id: VOICE,
      text: "",
      status: "Checking",
    })
    expect(status.structuredContent.reply_due).not.toBeNull()
    expect((await listen()).structuredContent).toMatchObject({
      state: "silence",
      reply_due: expect.any(String),
    })

    const spoken = await run("speak", { voice_id: VOICE, text: "Let me see." })
    expect(spoken.structuredContent.reply_due).toBeNull()
    expect((await listen()).structuredContent.reply_due).toBeNull()
  })

  it("comes with the turn, without what does not apply to it", async () => {
    phoneOn()
    const body = turn({ heard: "And Friday?", local: [] })
    postTurn(channel, body)
    const heard = await listen()

    expect(heard.structuredContent.turns).toEqual([
      { n: body.n, at: body.at, lang: "en", heard: "And Friday?" },
    ])
    expect(heard.content[0]!.text).toContain("never an approval")
    expect(heard.content[0]!.text).toContain(`\n[voice ${body.n}] And Friday?`)
  })

  it("is due for what they said while it spoke", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "And Friday?" }))
    const answer = await run("speak", { voice_id: VOICE, text: "Hello." })

    expect(answer.structuredContent.reply_due).not.toBeNull()
  })

  it("is due after an answer to a question", async () => {
    phoneOn()
    const waiting = run("ask", { voice_id: VOICE, question: "Shall I?" })
    await eventually(() => channel.held !== null)
    reportSay(channel, says().at(-1)!.data.say_id, "started")
    postTurn(channel, turn())

    expect((await waiting).structuredContent).toMatchObject({
      answered: true,
      reply_due: expect.any(String),
    })
  })

  it("is asked for in a turn sent as a message, and after it", async () => {
    phoneOn()
    await run("speak", { voice_id: VOICE, text: "Hello." })
    const body = turn({ session_id: "s1", session_attached: true })
    const posted = postTurn(channel, body)
    expect(posted).toMatchObject({
      route: "message",
      message: expect.stringContaining("speak one short line"),
    })
    turnSent(channel, body.turn_id)

    expect((await listen()).structuredContent.reply_due).not.toBeNull()
  })

  it("is not due for what the phone answered, no words or an ended call", async () => {
    phoneOn()
    postTurn(channel, turn({ handled_locally: true }))
    expect((await listen()).structuredContent.reply_due).toBeNull()
    postTurn(channel, turn({ heard: "" }))
    expect((await listen()).structuredContent.reply_due).toBeNull()

    postTurn(channel, turn({ heard: "Bye" }))
    setCallState(channel, "ended")
    expect((await listen()).structuredContent.reply_due).toBeNull()
  })
})

describe("a line the phone said in its place", () => {
  const listen = () => run("listen", { voice_id: VOICE, timeout_seconds: 1 })
  const line = (turnN: number, text = "I'm opening your calendar") => ({
    text,
    at: new Date().toISOString(),
    turn: turnN,
    waited_ms: 2_100,
  })
  const NOTE =
    'The phone said for you: "I\'m opening your calendar", because you did not speak within 2 seconds.'

  it("is told once, with the next answer, and leaves no line due", async () => {
    phoneOn()
    const said = turn({ heard: "What is on tomorrow?" })
    postTurn(channel, said)
    expect((await listen()).structuredContent.phone_said).toBeUndefined()
    const fallback = line(said.n)
    noteFallback(channel, fallback)
    noteFallback(channel, fallback)

    const next = await run("speak", {
      voice_id: VOICE,
      text: "",
      status: "Reading",
    })
    expect(next.structuredContent.phone_said).toContain(NOTE)
    expect(
      next.structuredContent.phone_said!.split("said for you"),
    ).toHaveLength(2)
    expect(next.structuredContent.reply_due).toBeNull()
    expect(next.content[0]!.text).toContain("yourself first next time")

    // Nor again in what the phone said since, as the next turn lists it.
    postTurn(
      channel,
      turn({
        local: [{ kind: "filler", text: fallback.text, at: fallback.at }],
      }),
    )
    const later = await listen()
    expect(later.structuredContent.phone_said).toBeUndefined()
    expect(later.structuredContent.turns[0]!.local).toBeUndefined()
    expect(later.structuredContent.reply_due).not.toBeNull()
  })

  it("releases no held call, and waits for one that is read", async () => {
    phoneOn()
    const gone = new AbortController()
    const waiting = run("listen", { voice_id: VOICE }, { signal: gone.signal })
    await eventually(() => channel.held !== null)
    noteFallback(channel, line(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(channel.held).not.toBeNull()
    gone.abort()
    await expect(waiting).rejects.toThrow()
    await eventually(() => channel.held === null)

    expect((await listen()).structuredContent.phone_said).toContain(NOTE)
  })

  it("goes with the next turn's message, the same words on a retry", async () => {
    phoneOn()
    noteFallback(channel, line(1))
    const body = turn({ session_id: "s1", session_attached: true })
    const first = postTurn(channel, body) as { message: string }
    expect(first.message).toContain(NOTE)
    // On its way: no other answer says it too.
    expect((await listen()).structuredContent.phone_said).toBeUndefined()
    turnNotSent(channel, body.turn_id)
    expect(postTurn(channel, body)).toEqual(first)
    turnSent(channel, body.turn_id)

    expect((await listen()).structuredContent.phone_said).toBeUndefined()
  })

  it("is told with the turn when its message never went", async () => {
    phoneOn()
    noteFallback(channel, line(1))
    const body = turn({ session_id: "s1", session_attached: true })
    postTurn(channel, body)
    turnNotSent(channel, body.turn_id)

    expect((await listen()).structuredContent.phone_said).toContain(NOTE)
  })

  it("blames nobody while the owner's words were on their way", async () => {
    phoneOn()
    const body = turn({ session_id: "s1", session_attached: true })
    postTurn(channel, body)
    noteFallback(channel, line(body.n))
    turnSent(channel, body.turn_id)

    const { phone_said: said, reply_due: due } = (await listen())
      .structuredContent
    expect(said).toContain("still on their way")
    expect(said).not.toContain("next time")
    expect(due).toBeNull()
  })

  /** As the app reports it: a turn without words, only for the line. */
  const report = (reason: "assistant_silent" | "first_line") =>
    turn({
      heard: "",
      handled_locally: true,
      local: [
        {
          kind: "filler",
          text: "Ah, tomorrow's diary",
          at: new Date().toISOString(),
          fallback: { reason, waited_ms: 2_100 },
        },
      ],
    })

  it("is taken from a turn that only reports it, which ends no call", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "What is on tomorrow?" }))
    await listen()
    const waiting = run("listen", { voice_id: VOICE, timeout_seconds: 1 })
    await eventually(() => channel.held !== null)
    const said = report("assistant_silent")
    expect(postTurn(channel, said).route).toBe("inbox")
    expect(postTurn(channel, said).route).toBe("duplicate")
    expect(channel.held).not.toBeNull()
    expect(channel.deliveredThrough).toBe(said.n)

    const { state, turns, phone_said, reply_due } = (await waiting)
      .structuredContent
    expect({ state, turns, reply_due }).toEqual({
      state: "silence",
      turns: [],
      reply_due: null,
    })
    expect(phone_said).toContain("did not speak within 2 seconds")
  })

  it.each([
    [{ reason: "later_one", waited_ms: 9_000_000 }, "assistant_silent"],
    [{ reason: "first_line" }, "first_line"],
    ["odd", undefined],
  ])("never costs the turn it is reported in (%o)", (fallback, reason) => {
    const said = report("first_line")
    const parsed = TURN_BODY.parse({
      ...said,
      local: [{ ...said.local[0], fallback }],
    })
    expect(parsed.local[0]!.fallback?.reason).toBe(reason)
  })

  it("does not count as delivered before the words it followed", async () => {
    phoneOn()
    const words = turn({ session_id: "s1", session_attached: true })
    postTurn(channel, words)
    postTurn(channel, report("assistant_silent"))
    expect(channel.deliveredThrough).toBe(0)
    turnSent(channel, words.turn_id)
    expect(channel.deliveredThrough).toBe(words.n + 1)

    const { phone_said: said, reply_due: due } = (await listen())
      .structuredContent
    expect(said).toContain("still on their way")
    expect(due).toBeNull()
  })

  it("blames nobody for a line it says after every turn", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "What is on tomorrow?" }))
    await listen()
    postTurn(channel, report("first_line"))

    const said = (
      await run("speak", { voice_id: VOICE, text: "Only the dentist." })
    ).structuredContent.phone_said
    expect(said).toContain('at once, before you: "Ah, tomorrow\'s diary"')
    expect(said).toContain("No need to repeat it.")
    expect(said).not.toMatch(/did not speak|next time/)
  })

  it("keeps the other lines and the words of a turn that has it too", async () => {
    phoneOn()
    const first = turn({ heard: "What is on tomorrow?" })
    postTurn(channel, first)
    const both = report("assistant_silent")
    postTurn(channel, {
      ...both,
      heard: "And Friday?",
      handled_locally: false,
      local: [
        ...both.local,
        { kind: "sound", text: "uh-huh", at: new Date().toISOString() },
      ],
    })

    const heard = (await listen()).structuredContent
    expect(heard.turns[1]).toMatchObject({
      heard: "And Friday?",
      local: [{ kind: "sound", text: "uh-huh" }],
    })
    // Said before these words, so they still want a reply.
    expect(heard.reply_due).not.toBeNull()
  })

  it("keeps a line due for what they said after it", async () => {
    phoneOn()
    const first = turn()
    postTurn(channel, first)
    postTurn(channel, turn({ heard: "And Friday?" }))
    await listen()
    noteFallback(channel, line(first.n))

    expect((await listen()).structuredContent.reply_due).not.toBeNull()
  })
})

describe("the rules after a compaction", () => {
  const listen = () => run("listen", { voice_id: VOICE, timeout_seconds: 1 })
  const RULES = "The rules of this call."
  const compacted = (seq: number, sessionId = "s1") =>
    noteCompacted(channel, { sessionId, seq, at: null, rules: RULES })
  const toSession = (over: Partial<TurnBody> = {}) =>
    turn({ session_id: "s1", session_attached: true, ...over })
  const message = (body: TurnBody) =>
    (postTurn(channel, body) as { message: string }).message

  it("go once with the next answer, whichever tool's", async () => {
    phoneOn()
    channel.sessionId = "s1"
    compacted(1)
    const next = await run("speak", { voice_id: VOICE, text: "Done." })
    expect(next.structuredContent.rules).toBe(RULES)
    expect(next.content[0]!.text).toContain(RULES)
    expect((await listen()).structuredContent.rules).toBeUndefined()

    compacted(2)
    expect((await listen()).structuredContent.rules).toBe(RULES)
  })

  it("go once with the next turn's message, after the words", () => {
    message(toSession())
    turnSent(channel, [...channel.inbox.keys()][0]!)
    compacted(1)
    const body = toSession({ heard: "What now?", local: [] })
    const sent = message(body)
    expect(sent.startsWith(`[voice ${body.n}] What now?\n\n${RULES}`)).toBe(
      true,
    )
    expect(sent).toContain("Reply now")
    turnSent(channel, body.turn_id)

    expect(message(toSession())).not.toContain(RULES)
  })

  it("stay due when the message did not go, and in one on its way are not said twice", async () => {
    phoneOn()
    compacted(1)
    const body = toSession()
    expect(message(body)).toContain(RULES)
    expect((await listen()).structuredContent.rules).toBeUndefined()
    turnNotSent(channel, body.turn_id)

    // The turn goes with this answer instead, and so do they.
    expect((await listen()).structuredContent.rules).toBe(RULES)
  })

  it("are another session's no more, nor of a call that ended", async () => {
    phoneOn()
    compacted(1)
    expect(message(toSession({ session_id: "s2" }))).not.toContain(RULES)
    channel.sessionId = "s1"
    setCallState(channel, "ended")
    expect((await listen()).structuredContent.rules).toBeUndefined()
  })
})

describe("what the phone hears of the session's work", () => {
  const activity = () =>
    events.filter((each) => each.event === "activity").at(-1)?.data

  it("marks a line that has more to come", async () => {
    phoneOn()
    await run("speak", {
      voice_id: VOICE,
      text: "I'll look for Anna's mail.",
      working: true,
    })
    expect(says()[0]!.data.working).toBe(true)
    expect(activity()).toMatchObject({ working: true, status: null })

    await run("speak", { voice_id: VOICE, text: "She wrote on Friday." })
    expect(says()[1]!.data.working).toBeUndefined()
    expect(activity()).toMatchObject({ working: false })
  })

  it("follows the turns, the statuses and the tools by name", async () => {
    phoneOn()
    postTurn(channel, turn())
    await run("listen", { voice_id: VOICE })
    expect(activity()).toMatchObject({ working: true, tools: [] })

    await client.callTool({
      name: "execute_read",
      arguments: { tool: "list_tools", arguments: {} },
    })
    expect(activity()!.tools).toMatchObject([
      { server: null, tool: "list_tools" },
    ])

    await run("listen", { voice_id: VOICE, timeout_seconds: 1 })
    expect(activity()).toMatchObject({ working: false })
    await run("listen", {
      voice_id: VOICE,
      timeout_seconds: 1,
      status: "Reading your mail",
    })
    expect(activity()).toMatchObject({
      working: true,
      status: { text: "Reading your mail", at: expect.any(String) },
    })
  })

  it("leaves out another assistant's calls, and says it all on a return", async () => {
    await run("speak", { voice_id: VOICE, text: "", status: "Reading" })
    const other = await connect(
      (await createApiToken(ctx, { name: "Other", allowAllServers: true }))
        .token,
    )
    await other.callTool({
      name: "execute_read",
      arguments: { tool: "list_tools", arguments: {} },
    })
    await other.close()
    phoneOn()

    expect(events[0]).toMatchObject({
      event: "hello",
      data: {
        activity: { working: true, status: { text: "Reading" }, tools: [] },
      },
    })
  })
})

describe("ask", () => {
  const options = [{ label: "Monday" }, { label: "Friday", detail: "late" }]
  const ask = (over: Record<string, unknown> = {}) =>
    run("ask", { voice_id: VOICE, question: "Which day?", options, ...over })

  it("is answered by a tap", async () => {
    phoneOn()
    const waiting = ask()
    await eventually(() => channel.held !== null)
    const said = says()[0]!.data
    expect(said.options.map((o: { id: string }) => o.id)).toEqual(["o1", "o2"])
    postTurn(
      channel,
      turn({ heard: "", answer_to: said.say_id, option_id: "o2" }),
    )

    expect((await waiting).structuredContent).toMatchObject({
      answered: true,
      answer: { text: "Friday", option: { id: "o2", label: "Friday" } },
    })
  })

  it("is answered by voice", async () => {
    phoneOn()
    const waiting = ask()
    await eventually(() => channel.held !== null)
    reportSay(channel, says().at(-1)!.data.say_id, "started")
    postTurn(channel, turn({ heard: "Make it Monday" }))

    expect((await waiting).structuredContent.answer).toEqual({
      text: "Make it Monday",
      option: null,
    })
  })

  it("hands a late answer over with what it answers", async () => {
    phoneOn()
    const answer = await ask({ timeout_seconds: 1 })
    expect(answer.structuredContent.answered).toBe(false)
    const id = answer.structuredContent.ask_id
    postTurn(channel, turn({ heard: "", answer_to: id, option_id: "o1" }))
    const later = await run("listen", { voice_id: VOICE })

    expect(later.structuredContent.turns[0]).toMatchObject({
      answer_to: id,
      option: { id: "o1", label: "Monday" },
    })
  })

  it("hands over what waited before it when nobody answers", async () => {
    phoneOn()
    postTurn(channel, turn({ heard: "By the way" }))
    const answer = await ask({ timeout_seconds: 1 })

    expect(answer.structuredContent).toMatchObject({
      answered: false,
      turns: [{ heard: "By the way" }],
    })
  })

  it("promises no answer once the call has ended", async () => {
    setCallState(channel, "ended")
    const answer = await ask()

    expect(answer.structuredContent.answered).toBe(false)
    expect(answer.content[0]!.text).toContain("ended the call")
    expect(answer.content[0]!.text).not.toContain("later turn")
  })

  it("asks again without being taken for a repeat", async () => {
    await ask({ timeout_seconds: 1 })
    expect((await ask({ timeout_seconds: 1 })).isError).toBeFalsy()
  })
})

it("knows a request of the call's own by its session handle, over another connection", async () => {
  forgetApprovalWatch()
  const { id, token } = await createApiToken(ctx, {
    name: "Chats",
    allowAllServers: true,
  })
  const over = (connection: string | null, session: string) =>
    detectClient(
      {
        ctx,
        tokenId: id,
        clientProfile: null,
        oauthClientName: null,
        clientSeen: null,
      },
      {
        initialize: false,
        labels: {},
        session,
        ...(connection ? { connection: connection.repeat(64) } : {}),
      },
    )
  const mine = makeSessionHandle(ctx.dek, id)
  const others = makeSessionHandle(ctx.dek, id)
  await client.close()
  client = await connect(token, over("a", mine))
  phoneOn()
  await run("speak", { voice_id: VOICE, text: "Hello." })

  const scopeOf = async (by: DetectedClient) => ({
    ...(await resolveApiToken(token))!,
    publicUrl: "https://pcp.test",
    client: by,
  })
  const asks = async (by: DetectedClient, tool: string) =>
    withPermission(await scopeOf(by), {
      kind: "access",
      input: {
        levels: [{ serverId: "pcp", tool, access: "allowed" }],
      },
    })
  await asks(over("b", mine), "one")
  await asks(over(null, mine), "two")
  await asks(over("b", others), "three")
  const helps = (session: string) =>
    makeHelperHandle(ctx.dek, id, {
      of: askerOfClient(over(null, session))!,
      name: "light switches",
      since: new Date(),
    })
  await asks(over("d", helps(mine)), "four")
  await asks(over("d", helps(others)), "five")

  expect(
    events
      .filter((each) => each.event === "approval")
      .map((each) => each.data as unknown as { asker: string; helper?: string })
      .map(({ asker, helper }) => [asker, helper]),
  ).toEqual([
    ["session", undefined],
    ["session", undefined],
    ["another", undefined],
    ["session", "light switches"],
    ["another", undefined],
  ])
  const { open } = await ownRequests(await scopeOf(over("c", mine)))
  expect(open.map((request) => request.own)).toEqual([
    true,
    true,
    false,
    true,
    false,
  ])
  forgetApprovalWatch()
})
