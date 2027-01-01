import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { forgetApprovalWatch, watchApprovals } from "./approvals"
import { voiceConfigChanged } from "./config"
import {
  deviceChannel,
  forgetChannels,
  moveCall,
  noteApproval,
  openStream,
  speakerChannel,
  sweep,
} from "./channel"
import { forgetVoiceLink, noteOwnerAskedFor, noteRequestEnded } from "./link"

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
  asker: string
  details?: unknown
  why?: string
  options: Array<{ id: string }>
}

const VOICE = `vc_${"e".repeat(26)}`
let events: Array<{ event: string; data: EventData }>

beforeEach(() => {
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
  events = []
})
afterEach(() => {
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
})

const ask = (
  tokenId: string,
  requestId: string,
  vaultId = "vault",
  expiresAt = Date.now() + 60_000,
  asker: string | null = null,
  why: string | null = null,
) =>
  noteOwnerAskedFor({
    vaultId,
    tokenId,
    requestId,
    label:
      "Run claude-sessions/start_session with a very long name indeed, yes",
    url: `https://pcp.test/permissions/${requestId}`,
    expiresAt,
    asker,
    facts: { text: 'Use the tool "start session".', more: false },
    why,
    details: {
      kind: "call",
      action: "use",
      server: null,
      server_kind: null,
      tool: null,
      access: null,
      calls: 1,
      items: null,
    },
  })

describe("requests on the phone", () => {
  it("shows only the pinned session's, and says when they end", () => {
    watchApprovals()
    const channel = deviceChannel("vault", "phone", VOICE)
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
    speakerChannel("vault", "session", VOICE)

    ask("other", "r0")
    ask("session", "r1", "another-vault")
    ask("session", "r2")
    ask("phone", "r3")

    const cards = events.filter((e) => e.event === "approval")
    expect(cards.map((e) => e.data.request_id)).toEqual(["r2"])
    expect(cards[0]!.data.label.length).toBeLessThanOrEqual(60)
    expect(Object.keys(cards[0]!.data).sort()).toEqual([
      "asker",
      "at",
      "details",
      "facts",
      "knock",
      "label",
      "request_id",
      "revision",
      "url",
    ])

    noteRequestEnded("r2", "allowed")
    noteRequestEnded("r3", "declined")
    noteRequestEnded("r0", "declined")

    expect(
      events.filter((e) => e.event === "approval_done").map((e) => e.data),
    ).toEqual([
      { request_id: "r2", outcome: "allowed", asker: "unknown" },
      { request_id: "r3", outcome: "declined" },
    ])
  })
})

describe("requests of sessions that share the call's token", () => {
  const hash = (letter: string) => letter.repeat(64)
  const asker = (kind: string, letter: string) => `${kind}:${letter.repeat(32)}`

  function call(kind: "conversation" | "connection") {
    watchApprovals()
    const channel = deviceChannel("vault", "phone", VOICE)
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
    speakerChannel("vault", "session", VOICE, `session\n${kind}\n${hash("a")}`)
    return channel
  }
  const cards = () =>
    events.filter((e) => e.event === "approval").map((e) => e.data)
  const askAs = (id: string, by: string | null) =>
    ask("session", id, "vault", Date.now() + 60_000, by)

  it("knows the call's own by its handle, whatever its connection", () => {
    const channel = call("connection")
    const own = asker("session", "h")
    const speaks = (session: string | null, handle: string | null) =>
      speakerChannel("vault", "session", VOICE, session, handle)
    const askOver = (id: string, handle: string, connection: string | null) =>
      noteApproval(
        "vault",
        "session",
        { request_id: id, label: "Run it", url: "", at: "" } as Parameters<
          typeof noteApproval
        >[2],
        Date.now() + 60_000,
        [handle, connection],
      )

    speaks(`session\nconnection\n${hash("a")}`, own)
    // It connected again since it last spoke.
    askOver("r1", own, asker("connection", "b"))
    askOver("r2", asker("session", "i"), asker("connection", "b"))
    // Its client has no connection id, and it left the handle out once.
    speaks(null, null)
    askOver("r3", own, null)
    askOver("r4", asker("session", "i"), null)

    moveCall(channel, {
      speakerId: `vc_${"f".repeat(26)}`,
      guest: false,
    } as Parameters<typeof moveCall>[1])
    askOver("r5", own, null)

    expect(cards().map((card) => card.asker)).toEqual([
      "session",
      "another",
      "session",
      "another",
      "another",
    ])
  })

  it("leaves out another conversation's", () => {
    call("conversation")
    askAs("r1", asker("conversation", "b"))
    noteRequestEnded("r1", "allowed")
    askAs("r2", asker("conversation", "a"))

    expect(events.some((e) => e.data.request_id === "r1")).toBe(false)
    expect(cards()).toEqual([
      expect.objectContaining({ request_id: "r2", asker: "session" }),
    ])
    expect(cards()[0]!.label).toMatch(/^Run claude-sessions/)
  })

  it("says so where it is another connection's, or cannot be told", () => {
    call("connection")
    askAs("r1", asker("connection", "a"))
    askAs("r2", asker("connection", "b"))
    askAs("r3", null)

    expect(cards().map((card) => card.asker)).toEqual([
      "session",
      "another",
      "unknown",
    ])
    expect(cards()[1]!.label).toMatch(/^Another session: Run/)
    expect(cards()[2]!.label).toMatch(/^Maybe another session: Run/)
    // The phone would word details as the call's own.
    expect(cards().map((card) => card.details !== undefined)).toEqual([
      true,
      false,
      true,
    ])
  })

  it("gives the asking assistant's own words as why, another session's too, and new ones again", () => {
    call("connection")
    const by = asker("connection", "b")
    const until = Date.now() + 60_000
    ask("session", "r1", "vault", until, by, "To book the flight")
    ask("session", "r1", "vault", until, by, "To book the flight")
    ask("session", "r1", "vault", until, by, "To cancel it")

    expect(cards().map(({ asker, why }) => [asker, why])).toEqual([
      ["another", "To book the flight"],
      ["another", "To cancel it"],
    ])
    expect(cards()[0]!.label).not.toContain("flight")
  })

  it("keeps those of a session the call left, as another's", () => {
    const channel = call("conversation")
    moveCall(channel, {
      speakerId: `vc_${"f".repeat(26)}`,
      guest: false,
    } as Parameters<typeof moveCall>[1])
    askAs("r1", asker("conversation", "a"))

    expect(cards()).toEqual([
      expect.objectContaining({ request_id: "r1", asker: "another" }),
    ])
  })
})

describe("a request that was asked again", () => {
  it("ends on the phone when the request does", () => {
    vi.useFakeTimers()

    try {
      watchApprovals()
      const channel = deviceChannel("vault", "phone", VOICE)
      speakerChannel("vault", "session", VOICE)
      const sink = {
        send: (event: string, data: unknown) =>
          void events.push({ event, data: data as EventData }),
        close: () => {},
      }
      openStream(channel, sink, null, {
        tokenExpiresAt: "2030-01-01T00:00:00Z",
        shareKeys: false,
      })
      const now = Date.now()
      ask("session", "r1", "vault", now + 60_000)
      ask("session", "r1", "vault", now + 120_000)
      const done = () => events.filter((e) => e.event === "approval_done")

      vi.advanceTimersByTime(61_000)
      sweep()
      expect(done()).toEqual([])
      vi.advanceTimersByTime(60_000)
      sweep()
      expect(done()[0]!.data).toMatchObject({
        request_id: "r1",
        outcome: "expired",
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("the voice settings", () => {
  it("tells that vault's phones when they change", () => {
    watchApprovals()
    watchApprovals()
    const sink = {
      send: (event: string, data: unknown) =>
        void events.push({ event, data: data as EventData }),
      close: () => {},
    }
    const hello = { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false }
    openStream(deviceChannel("vault", "phone", VOICE), sink, null, hello)

    voiceConfigChanged("another-vault")
    voiceConfigChanged("vault")

    expect(events.filter((e) => e.event === "config_changed")).toHaveLength(1)
    expect(events.at(-1)!.data).toEqual({ what: "voice" })
  })
})
