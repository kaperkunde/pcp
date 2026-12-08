import { describe, expect, it } from "vitest"

import { withListDefaults } from "./wire"

// A Google tool list read as the 2026-07-28 revision expects one: its cache
// hints filled in only where absent, and nothing else touched.

describe("a Google tool list's cache hints", () => {
  it("fills in only what is absent, as the revision reads it", () => {
    const tools = [{ name: "search_threads", inputSchema: { type: "object" } }]

    expect(
      withListDefaults({
        jsonrpc: "2.0",
        id: 2,
        result: { resultType: "complete", tools },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        resultType: "complete",
        tools,
        ttlMs: 0,
        cacheScope: "private",
      },
    })
    expect(withListDefaults({ id: 2, result: { tools, ttlMs: 5000 } })).toEqual(
      { id: 2, result: { tools, ttlMs: 5000, cacheScope: "private" } },
    )
  })

  it("leaves a list that has them, and every other message, as it is", () => {
    const listed = {
      id: 2,
      result: { tools: [], ttlMs: 60_000, cacheScope: "public" },
    }
    const call = { id: 3, result: { resultType: "complete", content: [] } }
    const error = { id: 4, error: { code: -32021, message: "no" } }
    const notification = { method: "notifications/message", params: {} }

    for (const message of [listed, call, error, notification, null, "x"]) {
      expect(withListDefaults(message)).toBe(message)
    }
  })
})
