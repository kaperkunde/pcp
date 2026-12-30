import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  deviceChannel,
  endTokenChannels,
  endVaultChannels,
  forgetChannels,
  hold,
  holdBack,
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
import {
  KEPT_LINE_AFTER_MS,
  MAX_INBOX_TURNS,
  MAX_WAITING_SAYS,
  SAY_TTL_MS,
} from "./limits"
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
const OTHER = `vc_${"d".repeat(26)}`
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

describe("the phone's tool calls over a reconnect", () => {
  const tool = (name: string, timeoutMs: number) =>
    callDevice("vault", "phone", { tool: name, arguments: {}, timeoutMs })

  it("never sends one its caller gave up, and sends one that waits", async () => {
    vi.useFakeTimers()
    const channel = open()
    const first = phone(channel)
    const lastId = first.events[1]!.id!
    const givenUp = tool("create_event", 1_000)
    void tool("get_location", 60_000)
    const missed = first.of("tool_call").at(-1)!.data as unknown as {
      call_id: string
    }
    first.detach()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await givenUp).toMatchObject({ error: { code: "timeout" } })

    const again = phone(channel, lastId)
    expect(again.events[0]!.data.replayed).toBe(true)
    expect(again.of("tool_call").map((e) => e.data)).toEqual([
      {
        call_id: missed.call_id,
        tool: "get_location",
        arguments: {},
        deadline_ms: 58_000,
      },
    ])
  })

  it("sends one that another conversation's stream was given", () => {
    const old = open()
    const lastId = phone(old).events[1]!.id!
    const next = phone(deviceChannel("vault", "phone", OTHER))
    void tool("get_time", 60_000)
    expect(next.of("tool_call")).toHaveLength(1)

    expect(phone(old, lastId).of("tool_call")).toHaveLength(1)
  })

  it("keeps those of the call the phone is in when an older one ends", async () => {
    const old = open()
    phone(old).detach()
    const next = phone(deviceChannel("vault", "phone", OTHER))
    void tool("get_time", 60_000)
    setCallState(old, "ended")

    expect(next.of("tool_cancel")).toEqual([])
  })
})

describe("a token that ends", () => {
  it("ends its phone's conversations, whose ids are free again", async () => {
    const channel = open()
    const stream = phone(channel)
    const held = hold(channel, { kind: "listen", ms: 60_000 })
    endTokenChannels(["another"])
    expect(stream.closed()).toBe(false)
    endTokenChannels(["phone"])

    expect(stream.of("bye")[0]!.data).toEqual({ reason: "revoked" })
    expect(stream.closed()).toBe(true)
    expect(await held).toMatchObject({ by: "ended" })
    expect(deviceChannel("vault", "phone2", VOICE).says.size).toBe(0)
  })

  it("releases a session's held call at once, with none of the turns", async () => {
    const channel = open()
    speakerChannel("vault", "session", VOICE)
    const held = hold(channel, { kind: "listen", ms: 60_000 })
    endTokenChannels(["session"])

    expect(await held).toEqual({ by: "revoked", turns: [] })
    // The pin stays: no other token reads what was said to it.
    expect(code(() => speakerChannel("vault", "two", VOICE))).toBe("forbidden")
  })

  it("forgets a deleted vault's conversations, and no other's", () => {
    const mine = phone(open())
    const other = phone(deviceChannel("vault2", "phone9", OTHER))
    endVaultChannels("vault")

    expect([mine.closed(), other.closed()]).toEqual([true, false])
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

describe("a line that was held back", () => {
  const heldBack = () => {
    vi.useFakeTimers()
    const channel = open()
    const { of } = phone(channel)
    postTurn(channel, turn())
    const held = holdBack(channel, { input: line("Hello."), content: null })
    expect(held).not.toBeNull()

    return () => of("say").map((each) => each.data.text)
  }

  it("is said when nothing comes in its place", () => {
    const spoken = heldBack()
    vi.advanceTimersByTime(KEPT_LINE_AFTER_MS)

    expect(spoken()).toEqual(["Hello."])
  })

  it("is not said any more once its channel is forgotten", () => {
    const spoken = heldBack()
    forgetChannels()
    vi.advanceTimersByTime(KEPT_LINE_AFTER_MS)

    expect(spoken()).toEqual([])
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
      "never an approval of anything",
    )
    // While it is being sent no listen takes it.
    expect(takeTurns(channel)).toEqual([])
    expect(postTurn(channel, body).route).toBe("duplicate")

    turnSent(channel, body.turn_id)
    expect(postTurn(channel, body).route).toBe("duplicate")
    expect(channel.deliveredThrough).toBe(body.n)
  })

  describe("a turn's message", () => {
    const send = (channel: Channel, over: Partial<TurnBody> = {}) => {
      const body = turn({
        session_id: "session_1",
        session_attached: true,
        ...over,
      })
      const { message } = postTurn(channel, body) as { message: string }
      turnSent(channel, body.turn_id)
      return { n: body.n, message }
    }
    const answer = (channel: Channel) =>
      reportSay(channel, speak(channel, line("Right.")).sayId, "finished")
    const isFull = ({ message }: { message: string }) =>
      message.includes("speak tool")

    it("is only the turn once the session was told how to answer", () => {
      const channel = open()
      const first = send(channel)
      expect(first.message).toContain(`voice_id ${channel.voiceId}`)
      answer(channel)

      const next = send(channel, { heard: "What's next?\n(pressed go ahead)" })
      expect(next.message).toBe(
        `[voice ${next.n}] What's next? (pressed go ahead)`,
      )
    })

    it("says again how to answer after one that got no spoken answer", () => {
      const channel = open()
      send(channel)
      answer(channel)
      expect(isFull(send(channel))).toBe(false)
      // A status is no answer.
      speak(channel, line("", { status: "Looking" }))
      expect(isFull(send(channel))).toBe(true)
      expect(isFull(send(channel))).toBe(false)
    })

    it("says it again every so often, and to another session", () => {
      const channel = open()
      const full = Array.from({ length: 23 }, () => {
        const sent = isFull(send(channel))
        answer(channel)
        return sent
      })
      expect(full.flatMap((each, index) => (each ? [index] : []))).toEqual([
        0, 21,
      ])
      expect(isFull(send(channel, { session_id: "session_2" }))).toBe(true)
    })

    it("still says it when the message that did was never sent", () => {
      const channel = open()
      const lost = turn({ session_id: "session_1", session_attached: true })
      postTurn(channel, lost)
      turnNotSent(channel, lost.turn_id)

      expect(isFull(send(channel))).toBe(true)
    })

    it("quotes only the last words heard of an interrupted line", () => {
      const channel = open()
      send(channel)
      answer(channel)
      const spoken = `${"Tomorrow is busy. ".repeat(10)}You start at nine`
      const { n, message } = send(channel, {
        heard: "Stop",
        typed: true,
        interrupted: {
          say_id: newSayId(),
          spoken,
          unspoken: "with the dentist",
          dropped: [],
        },
      })

      expect(message).toMatch(
        /^\[voice \d+ typed\] Stop\n\(interrupted you after "….{0,60}You start at nine"\)$/,
      )
      expect(message).toContain(`[voice ${n} typed]`)
    })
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

  it("lets a turn wake a session whose inbox small talk filled", () => {
    const channel = open()

    for (let i = 0; i < MAX_INBOX_TURNS; i++) {
      postTurn(channel, turn({ handled_locally: true }))
    }
    expect(code(() => postTurn(channel, turn({ handled_locally: true })))).toBe(
      "paced",
    )
    const body = turn({ session_id: "session_1", session_attached: true })
    expect(postTurn(channel, body).route).toBe("message")

    // It has a bound of its own.
    for (let i = 1; i < MAX_INBOX_TURNS; i++) {
      postTurn(channel, { ...body, turn_id: newTurnId(), n: ++turns })
    }
    expect(
      code(() =>
        postTurn(channel, { ...body, turn_id: newTurnId(), n: ++turns }),
      ),
    ).toBe("paced")
  })

  it("keeps the turns a call may not answer for the next one", async () => {
    const channel = open()
    const stream = phone(channel)
    const revoked = hold(channel, {
      kind: "listen",
      ms: 5_000,
      live: async () => false,
    })
    postTurn(channel, turn())
    expect(await revoked).toEqual({ by: "revoked", turns: [] })

    const gone = new AbortController()
    const aborted = hold(channel, {
      kind: "ask",
      ms: 5_000,
      signal: gone.signal,
    })
    gone.abort()
    expect(await aborted).toEqual({ by: "aborted", turns: [] })

    expect(stream.of("turns_delivered")).toEqual([])
    expect(takeTurns(channel)).toHaveLength(1)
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
