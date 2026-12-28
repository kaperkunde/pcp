import { describe, expect, it } from "vitest"

import { PcpError } from "../errors"
import { asVoiceError, fromOutcome, VoiceError } from "./errors"

function refused(outcome: Parameters<typeof fromOutcome>[0]) {
  try {
    fromOutcome(outcome)
  } catch (error) {
    return {
      status: (error as VoiceError).status,
      ...(error as VoiceError).toJSON().error,
    }
  }
  throw new Error("It answered.")
}

describe("a tool's outcome as the voice app's API answers it", () => {
  it("hands on an answer, whichever shape it came in", () => {
    expect(fromOutcome({ type: "ok", value: { a: 1 } })).toEqual({ a: 1 })
    expect(
      fromOutcome({
        type: "result",
        result: { content: [], structuredContent: { a: 1 } },
      }),
    ).toEqual({ a: 1 })
    expect(
      fromOutcome({
        type: "result",
        result: { content: [{ type: "text", text: '{"a":1}' }] },
      }),
    ).toEqual({ a: 1 })
    expect(
      fromOutcome({
        type: "result",
        result: { content: [{ type: "text", text: "Done." }] },
      }),
    ).toEqual({ text: "Done." })
  })

  it("says what the owner has to do, with the link", () => {
    expect(
      refused({
        type: "needs_owner",
        owner: {
          kind: "needs_owner",
          reason: "connect",
          url: "https://alice.pcp.gg/servers/1",
          label: "Connect Claude",
        },
        text: "",
      } as never),
    ).toMatchObject({
      status: 403,
      code: "needs_owner",
      kind: "sign_in",
      url: "https://alice.pcp.gg/servers/1",
      label: "Connect Claude",
      request_id: null,
    })
  })

  it.each([
    ["forbidden", 403, "blocked"],
    ["validation", 400, "validation"],
    ["paced", 429, "paced"],
    ["timeout", 504, "timeout"],
    ["upstream", 502, "upstream"],
  ])("maps %s to %i %s", (from, status, code) => {
    expect(
      refused({ type: "error", message: "No.", code: from as never }),
    ).toMatchObject({ status, code, message: "No." })
  })

  it("maps PCP's own refusals, and leaves a fault to the route", () => {
    expect(asVoiceError(new PcpError("not_found", "Gone."))).toMatchObject({
      code: "not_found",
      status: 404,
    })
    expect(asVoiceError(new Error("boom"))).toBeNull()
  })
})
