import { describe, expect, it } from "vitest"

import { placeholderIn, placeholderRefusal } from "./masked-placeholders"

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
