import { describe, expect, it } from "vitest"

import { alsoAllowedLead, alsoAllowedLeft } from "@/lib/also-allowed"

describe("what the owner's page says an answer also allowed", () => {
  const one = { what: "github-rest/git_create-ref", tokenName: "Claude" }

  it("counts the requests it settled, in the singular for one", () => {
    expect(alsoAllowedLead({ requests: [one], left: 0 })).toBe(
      "Also allowed 1 other waiting request this covers.",
    )
    expect(alsoAllowedLead({ requests: [one, one, one], left: 0 })).toBe(
      "Also allowed 3 other waiting requests this covers.",
    )
    expect(alsoAllowedLeft({ requests: [one], left: 0 })).toBeNull()
  })

  it("says how many it covers are still waiting past the bound", () => {
    expect(alsoAllowedLeft({ requests: [one], left: 4 })).toBe(
      "4 more are covered and still waiting for you.",
    )
    expect(alsoAllowedLeft({ requests: [one], left: 1 })).toBe(
      "1 more is covered and still waiting for you.",
    )
  })
})
