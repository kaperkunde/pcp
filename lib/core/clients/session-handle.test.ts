import { randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"

import {
  helperName,
  makeHelperHandle,
  makeSessionHandle,
  MAX_SESSION_CHARS,
  readSessionHandle,
} from "./session-handle"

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

describe("a helper's handle", () => {
  const dek = randomBytes(32)
  const of = `session:${"ab".repeat(16)}`
  const since = new Date(Date.UTC(2026, 11, 31, 9))

  it("says whose helper it is and what it is called, for its token alone", () => {
    for (const [root, name] of [
      [of, "light switches"],
      [`conversation:${"0f".repeat(16)}`, "Één lámp 2"],
      [of, "x".repeat(30)],
    ] as const) {
      const handle = makeHelperHandle(dek, "token-a", { of: root, name, since })

      expect(handle.length).toBeLessThan(MAX_SESSION_CHARS)
      expect(readSessionHandle(dek, "token-a", ` ${handle}\n`)).toMatchObject({
        since,
        helper: { of: root, name },
      })
      expect(readSessionHandle(dek, "token-b", handle)).toBeNull()
      expect(readSessionHandle(randomBytes(32), "token-a", handle)).toBeNull()
    }
  })

  it("is refused when any of it was changed, its name too", () => {
    const handle = makeHelperHandle(dek, "token-a", { of, name: "lamp", since })

    for (const at of [4, 20, 35, 60]) {
      const other = handle[at] === "a" ? "b" : "a"
      const changed = handle.slice(0, at) + other + handle.slice(at + 1)
      expect(readSessionHandle(dek, "token-a", changed), `at ${at}`).toBeNull()
    }

    for (const text of [
      handle.replace("lamp", "door"),
      handle.replace("_lamp", ""),
      handle.replace("psh_", "ps_"),
      "psh_",
      "psh__lamp",
    ]) {
      expect(readSessionHandle(dek, "token-a", text), text).toBeNull()
    }
  })

  it("is for one session only, under a plain name", () => {
    expect(() =>
      makeHelperHandle(dek, "token-a", {
        of: `connection:${"ab".repeat(16)}`,
        name: "lamp",
        since,
      }),
    ).toThrow("one session")
    expect(helperName("  light-switches  2 ")).toBe("light switches 2")
    for (const bad of ["", "a_b", 'a" b', "a\u202Eb", "a.b", "x".repeat(31)]) {
      expect(helperName(bad), bad).toBeNull()
    }
  })
})
