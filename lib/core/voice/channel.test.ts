import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  deviceChannel,
  forgetChannels,
  hold,
  openStream,
  postTurn,
  reportSay,
  setCallState,
  speak,
  speakerChannel,
  takeTurns,
  turnNotSent,
  turnSent,
  waitSpoken,
  type Channel,
  type SayInput,
  type StreamSink,
} from "./channel"
import { newSayId, newTurnId } from "./ids"
import { MAX_INBOX_TURNS, MAX_WAITING_SAYS, SAY_TTL_MS } from "./limits"
import { callDevice, forgetVoiceLink } from "./link"
import type { TurnBody } from "./turns"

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
}

const VOICE = `vc_${"b".repeat(26)}`
const HELLO = { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false }

beforeEach(() => {
  forgetVoiceLink()
  forgetChannels()
})
afterEach(() => {
  vi.useRealTimers()
  forgetVoiceLink()
  forgetChannels()
})

const open = () => deviceChannel("vault", "phone", VOICE)

function phone(channel: Channel, last: string | null = null) {
  const events: Array<{ event: string; data: EventData; id?: string }> = []
  let closed = false
  const sink: StreamSink = {
    send: (event, data, id) =>
      void events.push({ event, data: data as EventData, id }),
    close: () => void (closed = true),
  }
  const detach = openStream(channel, sink, last, HELLO)

  return {
    events,
    detach,
    closed: () => closed,
    of: (name: string) => events.filter((each) => each.event === name),
  }
}

const line = (text: string, over: Partial<SayInput> = {}): SayInput => ({
  kind: "speak",
  text,
  lang: null,
  status: null,
  options: null,
  interrupt: false,
  ...over,
})

let turns = 0
const turn = (over: Partial<TurnBody> = {}): TurnBody => ({
  turn_id: newTurnId(),
  n: ++turns,
  at: new Date().toISOString(),
  lang: "en",
  heard: "What is on tomorrow?",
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
})

const code = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code: string }).code
  }
  return null
}

describe("whose channel it is", () => {
  it("is the vault's, the phone that opened it and the first session's", () => {
    open()

    expect(code(() => speakerChannel("other", "s", VOICE))).toBe("not_found")
    expect(code(() => deviceChannel("vault", "phone2", VOICE))).toBe("conflict")
    expect(code(() => speakerChannel("vault", "one", VOICE))).toBe(null)
    expect(code(() => speakerChannel("vault", "two", VOICE))).toBe("forbidden")
    expect(open().attached).toBe(true)
  })
})

describe("the stream", () => {
  it("says hello, then a snapshot, and replays what was missed", () => {
    const channel = open()
    speak(channel, line("One."))
    const first = phone(channel)

    expect(first.events.map((e) => e.event)).toEqual(["hello", "snapshot"])
    expect(first.events[0]!.data).toMatchObject({
      replayed: false,
      voice_id: VOICE,
    })
    expect(first.events[1]!.data.says).toHaveLength(1)
    const lastId = first.events[1]!.id!
    first.detach()
    speak(channel, line("Two."))

    const again = phone(channel, lastId)
    expect(again.events.map((e) => e.event)).toEqual(["hello", "say"])
    expect(again.events[0]!.data.replayed).toBe(true)
    expect(again.events[1]!.data.text).toBe("Two.")
  })

  it("answers a snapshot past the window or for another epoch", () => {
    vi.useFakeTimers()
    const channel = open()
    const first = phone(channel)
    const lastId = first.events[1]!.id!
    speak(channel, line("Old."))
    vi.advanceTimersByTime(11 * 60_000)
    speak(channel, line("New."))

    expect(phone(channel, lastId).events[1]!.event).toBe("snapshot")
    expect(phone(channel, `zzzzzzzz:0`).events[1]!.event).toBe("snapshot")
  })

  it("is one per phone: a newer one ends the older with bye", () => {
    const channel = open()
    const first = phone(channel)
    const second = phone(channel)

    expect(first.of("bye")[0]!.data).toEqual({ reason: "replaced" })
    expect(first.closed()).toBe(true)
    first.detach()
    speak(channel, line("Hi."))
    expect(second.of("say")).toHaveLength(1)
  })

  it("carries the phone's tool calls", async () => {
    const channel = open()
    const stream = phone(channel)
    const waiting = callDevice("vault", "phone", {
      tool: "get_time",
      arguments: {},
      timeoutMs: 1_000,
    })

    expect(stream.of("tool_call")).toHaveLength(1)
    setCallState(channel, "ended")
    expect(stream.of("tool_cancel")).toHaveLength(1)
    await waiting
  })
})

describe("what is said", () => {
  it("is kept for a phone that is away, and expires", () => {
    vi.useFakeTimers()
    const channel = open()
    const said = speak(channel, line("Later."))
    expect(said.delivered).toBe(false)

    const stream = phone(channel)
    expect(stream.events[1]!.data.says).toHaveLength(1)
    vi.advanceTimersByTime(SAY_TTL_MS)
    deviceChannel("vault", "phone", VOICE)

    expect(stream.of("say_cancel")[0]!.data).toEqual({
      say_ids: [said.sayId],
      reason: "expired",
    })
  })

  it("has a bound, and an interrupting line drops the waiting ones", () => {
    const channel = open()
    const stream = phone(channel)

    for (let i = 0; i < MAX_WAITING_SAYS; i++) speak(channel, line("x"))
    expect(code(() => speak(channel, line("x")))).toBe("paced")

    speak(channel, line("Stop.", { interrupt: true }))
    expect(stream.of("say_cancel")[0]!.data.say_ids).toHaveLength(
      MAX_WAITING_SAYS,
    )
  })

  it("waits for the phone to have said it", async () => {
    const channel = open()
    const { sayId, entry } = speak(channel, line("Hi."))
    const waiting = waitSpoken(entry!, 5_000)

    reportSay(channel, sayId, "started")
    reportSay(channel, sayId, "finished")

    expect(await waiting).toBe("finished")
    expect(code(() => reportSay(channel, newSayId(), "finished"))).toBe(
      "not_found",
    )
  })
})

describe("turns", () => {
  it("goes to a held call, and is delivered once", async () => {
    const channel = open()
    const stream = phone(channel)
    const held = hold(channel, { kind: "listen", ms: 5_000 })
    const body = turn()

    expect(postTurn(channel, body).route).toBe("listen")
    expect((await held).turns.map((t) => t.turn.n)).toEqual([body.n])
    expect(postTurn(channel, body).route).toBe("duplicate")
    expect(takeTurns(channel)).toEqual([])
    expect(stream.of("turns_delivered")[0]!.data).toEqual({ through: body.n })
  })

  it("sends a message to a session that is not listening", () => {
    const channel = open()
    const body = turn({ session_id: "session_1", session_attached: true })
    const posted = postTurn(channel, body)

    expect(posted).toMatchObject({ route: "message", sessionId: "session_1" })
    expect((posted as { message: string }).message).toContain(
      "not an approval of anything",
    )
    // While it is being sent no listen takes it.
    expect(takeTurns(channel)).toEqual([])
    expect(postTurn(channel, body).route).toBe("duplicate")

    turnSent(channel, body.turn_id)
    expect(postTurn(channel, body).route).toBe("duplicate")
    expect(channel.deliveredThrough).toBe(body.n)
  })

  it("keeps a turn that could not be sent, to be sent on the next post", () => {
    const channel = open()
    const body = turn({ session_id: "session_1", session_attached: true })
    postTurn(channel, body)
    turnNotSent(channel, body.turn_id)

    expect(postTurn(channel, body).route).toBe("message")
  })

  it("keeps what the phone answered itself, and never wakes a session", () => {
    const channel = open()
    const body = turn({
      handled_locally: true,
      session_id: "session_1",
      session_attached: true,
    })

    expect(postTurn(channel, body).route).toBe("inbox")
    expect(takeTurns(channel)).toHaveLength(1)
  })

  it("waits in a bounded inbox before there is a session", () => {
    const channel = open()

    for (let i = 0; i < MAX_INBOX_TURNS; i++) {
      expect(postTurn(channel, turn()).route).toBe("inbox")
    }
    expect(code(() => postTurn(channel, turn()))).toBe("paced")
  })

  it("answers a held call with the state once the call ends", async () => {
    const channel = open()
    const held = hold(channel, { kind: "listen", ms: 5_000 })
    setCallState(channel, "ended")

    expect(await held).toMatchObject({ by: "ended", turns: [] })
    expect(speak(channel, line("x")).delivered).toBe(false)
  })

  it("lets a newer call take over", async () => {
    const channel = open()
    const first = hold(channel, { kind: "listen", ms: 5_000 })
    const second = hold(channel, { kind: "listen", ms: 1 })

    expect(await first).toMatchObject({ by: "superseded", turns: [] })
    expect(await second).toMatchObject({ by: "timeout" })
  })
})
