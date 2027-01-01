import { describe, expect, it } from "vitest"

import { PcpError } from "./errors"
import { plainHttpSignInWarning, signInFailureReason } from "./sign-in-failure"

describe("plainHttpSignInWarning", () => {
  it("warns of plain http to another machine, as the SDK judges it", () => {
    for (const url of ["http://192.168.1.20:8123/mcp", "http://127.0.0.2/"]) {
      expect(plainHttpSignInWarning({ url }), url).toMatch(/probably cannot/)
    }

    for (const url of [
      "https://home.example.com/mcp",
      "http://localhost:3000/mcp",
      "http://app.localhost/mcp",
      "http://127.0.0.1/mcp",
      "http://[::1]/mcp",
      "imap://mail.lan:143",
    ]) {
      expect(plainHttpSignInWarning({ url }), url).toBeNull()
    }
  })

  it("goes by the token address where the schema names one", () => {
    const url = "http://api.lan/v1"

    expect(
      plainHttpSignInWarning({ url, tokenUrl: "https://id.lan/token" }),
    ).toBeNull()
    expect(
      plainHttpSignInWarning({ url, tokenUrl: "http://id.lan/token" }),
    ).toMatch(/OAuth cannot be finished here/)
  })
})

describe("signInFailureReason", () => {
  it("is one line, and never an answer's whole body", () => {
    expect(signInFailureReason(new PcpError("state", "a\n\nb"))).toBe("a b")
    expect(
      signInFailureReason(
        new Error(
          "HTTP 502: Invalid OAuth error response: SyntaxError. Raw body: <html>\nx",
        ),
      ),
    ).toBe(
      "PCP could not finish signing in (HTTP 502: the sign-in server's answer was not an OAuth one).",
    )
  })
})
