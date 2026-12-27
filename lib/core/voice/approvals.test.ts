import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { forgetApprovalWatch, watchApprovals } from "./approvals"
import { voiceConfigChanged } from "./config"
import {
  deviceChannel,
  forgetChannels,
  openStream,
  speakerChannel,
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

const ask = (tokenId: string, requestId: string, vaultId = "vault") =>
  noteOwnerAskedFor({
    vaultId,
    tokenId,
    requestId,
    label:
      "Run claude-sessions/start_session with a very long name indeed, yes",
    url: `https://pcp.test/permissions/${requestId}`,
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
      "at",
      "label",
      "request_id",
      "url",
    ])

    noteRequestEnded("r2", "allowed")
    noteRequestEnded("r3", "declined")
    noteRequestEnded("r0", "declined")

    expect(
      events.filter((e) => e.event === "approval_done").map((e) => e.data),
    ).toEqual([
      { request_id: "r2", outcome: "allowed" },
      { request_id: "r3", outcome: "declined" },
    ])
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
