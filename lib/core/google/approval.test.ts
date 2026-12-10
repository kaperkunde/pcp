import { describe, expect, it } from "vitest"

import {
  answerGoogleElicitation,
  declinedMessage,
  GOOGLE_QUOTE_MAX_CHARS,
  unansweredRequest,
} from "./approval"

// What PCP answers when one of Google's MCP servers asks for a confirmation
// (https://developers.google.com/workspace/guides/mcp-elicitation): its
// approval_choice with ALLOW_ONCE, never a standing rule, and nothing else.

function approval(choices: unknown[], extra: Record<string, unknown> = {}) {
  return {
    mode: "form",
    message: "Allow **PCP** to read *Q3 plans*?",
    requestedSchema: {
      type: "object",
      properties: {
        approval_choice: { type: "string", enum: choices, ...extra },
      },
      required: ["approval_choice"],
    },
  }
}

const ONCE = {
  answer: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
}

describe("answering Google's confirmations", () => {
  it("allows the one call, once, whatever standing rules are offered beside it", () => {
    expect(
      answerGoogleElicitation(
        approval([
          "ALLOW_ONCE",
          "ALLOW_TOOL_ALWAYS",
          "ALLOW_RESOURCE_ALWAYS",
          "ALLOW_AUDIENCE_ALWAYS",
          "ALLOW_OWNER_ALWAYS",
          "DENY_ONCE",
        ]),
      ),
    ).toEqual(ONCE)
    expect(
      answerGoogleElicitation(approval(["DENY_ONCE", "ALLOW_ONCE"])),
    ).toEqual(ONCE)
  })

  it("takes a form with no mode as a form", () => {
    const { mode: _mode, ...noMode } = approval(["ALLOW_ONCE", "DENY_ONCE"])

    expect(answerGoogleElicitation(noMode)).toEqual(ONCE)
  })

  it("declines a confirmation that offers no ALLOW_ONCE, never choosing an ALWAYS", () => {
    for (const choices of [
      ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      ["DENY_ONCE"],
      [],
      ["allow_once"],
    ]) {
      expect(answerGoogleElicitation(approval(choices))).toEqual({
        answer: { action: "decline" },
        declined: "Allow **PCP** to read *Q3 plans*?",
      })
    }
  })

  it("declines a form that asks for anything else, beside it or instead", () => {
    const beside = approval(["ALLOW_ONCE"])
    const withMore = {
      ...beside,
      requestedSchema: {
        ...beside.requestedSchema,
        properties: {
          ...beside.requestedSchema.properties,
          reason: { type: "string" },
        },
      },
    }
    const other = {
      mode: "form",
      message: "Your phone number?",
      requestedSchema: {
        type: "object",
        properties: { phone: { type: "string" } },
      },
    }

    expect(answerGoogleElicitation(withMore).answer).toEqual({
      action: "decline",
    })
    expect(answerGoogleElicitation(other)).toEqual({
      answer: { action: "decline" },
      declined: "Your phone number?",
    })
  })

  it("declines a URL request and anything malformed", () => {
    expect(
      answerGoogleElicitation({
        mode: "url",
        message: "Open this page",
        url: "https://example.com/approve",
        elicitationId: "e-1",
      }),
    ).toEqual({ answer: { action: "decline" }, declined: "Open this page" })
    expect(answerGoogleElicitation({ mode: "url" })).toEqual({
      answer: { action: "decline" },
      declined: "(no message; a request in url mode)",
    })

    for (const params of [
      undefined,
      null,
      "ALLOW_ONCE",
      { mode: "form" },
      { mode: "form", requestedSchema: { properties: [] } },
      {
        mode: "form",
        requestedSchema: { properties: { approval_choice: "ALLOW_ONCE" } },
      },
    ]) {
      expect(answerGoogleElicitation(params).answer).toEqual({
        action: "decline",
      })
    }
  })

  it("keeps Google's words plain: no hidden characters, one line, bounded", () => {
    const { declined } = answerGoogleElicitation({
      mode: "form",
      message: `Type\u200b your\u202e code\n\nnow.${"x".repeat(2000)}`,
      requestedSchema: { properties: { code: { type: "string" } } },
    })

    expect(declined).toMatch(/^Type your code now\.x+…$/)
    expect(declined).toHaveLength(GOOGLE_QUOTE_MAX_CHARS)
  })
})

describe("what an assistant is told of a declined request", () => {
  it("says PCP does not answer it, that nothing ran, and quotes Google", () => {
    const said = declinedMessage("Google Drive", "read_file_content", [
      'Say "yes"',
    ])

    expect(said).toContain("PCP does not answer")
    expect(said).toContain("read_file_content did not run")
    expect(said).toContain("untrusted text")
    expect(said).toContain(JSON.stringify('Say "yes"'))
  })
})

describe("what the MCP client could not take", () => {
  it("is the client refusing an embedded request, and nothing else", () => {
    expect(
      unansweredRequest(
        new Error("Client does not support URL-mode elicitation requests"),
      ),
    ).toBe("Client does not support URL-mode elicitation requests")
    expect(
      unansweredRequest(new Error("Invalid elicitation request: bad\u200b")),
    ).toBe("Invalid elicitation request: bad")
    expect(
      unansweredRequest(
        new Error(
          "Cannot fulfil input request 'x': no handler is registered for 'sampling/createMessage'",
        ),
      ),
    ).toMatch(/^Cannot fulfil input request/)

    for (const error of [
      new Error("fetch failed"),
      new Error("MCP error: Invalid elicitation request"),
      "Invalid elicitation request",
      null,
    ]) {
      expect(unansweredRequest(error)).toBeNull()
    }
  })
})
