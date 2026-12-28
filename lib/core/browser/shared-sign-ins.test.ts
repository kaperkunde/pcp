import { describe, expect, it } from "vitest"

import type { StorageState } from "./profile"
import { cookieChanges } from "./shared-sign-ins"

// Which cookies go from one context to the other: what changed in one since
// both held the same, never what both changed.

type Cookie = StorageState["cookies"][number]

function cookie(value: string, extra: Partial<Cookie> = {}): Cookie {
  return {
    name: "session",
    value,
    domain: "site.test",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
    ...extra,
  }
}

const KEY = JSON.stringify(["session", "site.test", "/", null])
const held = (value: string) =>
  new Map([[KEY, JSON.stringify([value, -1, true, false, "Lax"])]])

describe("cookieChanges", () => {
  it("carries a new or changed cookie to the other jar, either way", () => {
    expect(cookieChanges(new Map(), [cookie("a")], [])).toEqual({
      toFirst: [],
      toSecond: [cookie("a")],
    })
    expect(
      cookieChanges(held("old"), [cookie("old")], [cookie("new")]),
    ).toEqual({ toFirst: [cookie("new")], toSecond: [] })
  })

  it("carries a removal as an expired cookie", () => {
    expect(cookieChanges(held("a"), [], [cookie("a")])).toEqual({
      toFirst: [],
      toSecond: [cookie("", { expires: 1 })],
    })
  })

  it("leaves what both changed, and what is the same but for an expiry's fraction", () => {
    const none = { toFirst: [], toSecond: [] }
    expect(cookieChanges(held("old"), [cookie("a")], [cookie("b")])).toEqual(
      none,
    )
    expect(
      cookieChanges(
        new Map(),
        [cookie("a", { expires: 100.2 })],
        [cookie("a", { expires: 100.3 })],
      ),
    ).toEqual(none)
  })
})
