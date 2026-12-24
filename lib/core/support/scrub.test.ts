import { describe, expect, it } from "vitest"

import { NO_FACTS, type OwnerFacts } from "../repos/personal-data"
import { scrubReport, textsIn } from "./scrub"

const facts: OwnerFacts = {
  ...NO_FACTS,
  hosts: ["nas.example.net"],
  labels: ["gondola"],
  names: ["Ada"],
}

function scrubbed(text: string, values: string[] = []) {
  return scrubReport(text, { facts, values, max: 2_000 })
}

describe("scrubReport", () => {
  it.each([
    ["see https://nas.example.net/x?key=1 now", "see [address] now"],
    ["ssh to box.example.org:2222 fails", "ssh to [address] fails"],
    ["on printer.lan it fails", "on [address] it fails"],
    ["at 10.0.0.12 and 192.168.1.4:80", "at [address] and [address]:80"],
    ["mail ada.l@example.org about it", "mail [email address] about it"],
    ["gondola is slow, says Ada", "[address] is slow, says [name]"],
    ["password: hunter2", "password: [secret]"],
    ["Authorization: Bearer abcd1234", "Authorization: [secret]"],
    ["sent Bearer abcdefgh12345678", "sent [secret]"],
    ["with ghp_0123456789abcdefghijABCDEFGHIJ", "with [secret]"],
    ["with sk-test-key-0123456789", "with [secret]"],
  ])("takes the private part out of %j", (text, clean) => {
    expect(scrubbed(text)).toMatchObject({ text: clean })
    expect(scrubbed(text).removed).toBeGreaterThan(0)
  })

  it.each([
    "pcp.call on README.md failed in lib/core/agent/review.ts",
    "execute_destructive refuses propose_settings_change in PCP 0.7.1",
    "The token page is slow. The password form too.",
  ])("leaves %j as it is", (text) => {
    expect(scrubbed(text)).toEqual({ text, removed: 0 })
  })

  it("takes a call's arguments out, the longest first", () => {
    const values = textsIn({
      to: "Blue door",
      items: [{ note: "Blue door 7" }],
    })

    expect(scrubbed("It said Blue door 7 and Blue door.", values).text).toBe(
      "It said [value] and [value].",
    )
  })
})
