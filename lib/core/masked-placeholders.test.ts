import { describe, expect, it } from "vitest"

import {
  placeholderIn,
  placeholderRefusal,
  placeholdersIn,
} from "./masked-placeholders"

// A placeholder PCP showed in place of a kept value is not the value: a
// call that changes things refuses it in its arguments (#206).

describe("a placeholder in a call's arguments", () => {
  it("is found in any string, at any depth, and in keys", () => {
    const id = "e6374ae0-96d2-4333-939a-d14b01363177"

    expect(placeholderIn({ body: `the AI [kept: ${id}] workgroup` })).toBe(
      `[kept: ${id}]`,
    )
    expect(
      placeholderIn({ pages: [{ text: ["a", "[kept: body.token]"] }] }),
    ).toBe("[kept: body.token]")
    expect(placeholderIn({ "[secret: Bank password]": "x" })).toBe(
      "[secret: Bank password]",
    )
    expect(placeholderIn(`[secret: Bank password]`)).toBe(
      "[secret: Bank password]",
    )
  })

  it("is not a handle, nor text that only looks a little like one", () => {
    expect(placeholderIn({ token: { $result: "abc" } })).toBeNull()
    expect(placeholderIn({ token: { $secret: "Bank password" } })).toBeNull()
    expect(
      placeholderIn({ text: "kept: abc, [kept:abc], [kept: ], [notes: x]" }),
    ).toBeNull()
    expect(placeholderIn({ n: 1, ok: true, none: null })).toBeNull()
  })

  it("stops at the handles' bounds", () => {
    let deep: unknown = "[kept: abc]"

    for (let level = 0; level < 100; level++) deep = { deep }

    expect(placeholderIn(deep)).toBeNull()
  })

  it("is refused with what to pass instead", () => {
    const kept = placeholderRefusal("site/update_page", "[kept: abc]")
    expect(kept).toContain("site/update_page was not called")
    expect(kept).toContain('{"$result": "<id>"}')

    const secret = placeholderRefusal("browser/type", "[secret: Bank]")
    expect(secret).toContain('{"$secret": "<name>"}')
  })
})

describe("the placeholders PCP may put back with the owner's yes (#208)", () => {
  it("are the [kept: <id>] ones in values, once each, in order", () => {
    expect(
      placeholdersIn({
        body: "The [kept: a1] and [kept: b2] keys, and [kept: a1] again.",
        list: [{ note: "[kept: body.token]" }],
        handle: { $result: "c3" },
      }),
    ).toEqual({ kept: ["a1", "b2", "body.token"], other: null })
    expect(placeholdersIn({ n: 1, text: "none" })).toEqual({
      kept: [],
      other: null,
    })
  })

  it("never a secret's, or one in a key", () => {
    expect(
      placeholdersIn({ text: "[kept: a1] typed [secret: Bank password]" }),
    ).toMatchObject({ other: "[secret: Bank password]" })
    expect(placeholdersIn({ "[kept: a1]": "x" })).toMatchObject({
      other: "[kept: a1]",
    })
  })
})
