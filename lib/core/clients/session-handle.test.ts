import { randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"

import { makeSessionHandle, readSessionHandle } from "./session-handle"

describe("a session handle", () => {
  const dek = randomBytes(32)

  it("is known again for its token and vault alone, with when it was made", () => {
    const at = Date.UTC(2026, 11, 31, 9)
    const handle = makeSessionHandle(dek, "token-a", at)
    const known = readSessionHandle(dek, "token-a", ` ${handle}\n`)

    expect(known?.since.getTime()).toBe(at)
    expect(known?.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(readSessionHandle(dek, "token-b", handle)).toBeNull()
    expect(readSessionHandle(randomBytes(32), "token-a", handle)).toBeNull()
    expect(makeSessionHandle(dek, "token-a", at)).not.toBe(handle)
  })

  it("is refused when any of it was changed", () => {
    const handle = makeSessionHandle(dek, "token-a")

    for (const at of [3, 15, 30, handle.length - 5]) {
      const other = handle[at] === "a" ? "b" : "a"
      const changed = handle.slice(0, at) + other + handle.slice(at + 1)
      expect(readSessionHandle(dek, "token-a", changed), `at ${at}`).toBeNull()
    }

    for (const text of [undefined, "", "ps_", "ch_abc", handle.slice(0, -2)]) {
      expect(readSessionHandle(dek, "token-a", text)).toBeNull()
    }
  })
})
