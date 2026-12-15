import { describe, expect, it } from "vitest"

import type { ToolAccess } from "../constants"
import {
  decideLevel,
  labelFor,
  readArgument,
  type GatewayGrouping,
} from "./decide"
import type { ScriptRunner } from "./run"

const grouping = (
  levels: Record<string, ToolAccess>,
  argument = "/to",
): GatewayGrouping => ({
  id: "gr",
  serverId: "s",
  tool: "send",
  argument,
  canonical: "return args",
  label: "return args",
  calls: [],
  groups: [
    { id: "g1", name: "Family", values: [{ id: "mom", label: "Mom" }] },
    {
      id: "g2",
      name: "Work",
      values: [
        { id: "mom", label: "Mom" },
        { id: "boss", label: null },
      ],
    },
  ],
  levels: new Map(Object.entries(levels)),
})

const identity: ScriptRunner = async (_g, which, value) =>
  which === "canonical" ? value : `label:${value}`

describe("readArgument", () => {
  it("reads text and numbers at a pointer, nothing else", () => {
    expect(readArgument({ to: "a" }, "/to")).toBe("a")
    expect(readArgument({ a: { b: 7 } }, "/a/b")).toBe("7")
    expect(readArgument({ to: { x: 1 } }, "/to")).toBeNull()
    expect(readArgument({}, "/to")).toBeNull()
    expect(readArgument({ to: ["x"] }, "/to/1")).toBeNull()
    expect(readArgument({ to: ["x"] }, "/to/0")).toBe("x")
    // A kept value to put back later cannot be read as it is.
    expect(readArgument({ to: "[kept: abc-123]" }, "/to")).toBeNull()
  })
})

describe("decideLevel", () => {
  it("matches a value exactly and takes the group's level", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g1: "allowed" }),
      args: { to: "mom" },
      base: "ask",
      run: identity,
    })
    expect(decided.access).toBe("allowed")
    expect(decided.groups.map((g) => g.id)).toEqual(["g1"])
    expect(decided.canonical).toBe("mom")
  })

  it("carries only the groups that gave the level", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g1: "allowed", g2: "ask" }),
      args: { to: "mom" },
      base: "allowed",
      run: identity,
    })
    expect(decided.access).toBe("ask")
    expect(decided.groups.map((g) => g.id)).toEqual(["g2"])
  })

  it("takes the strictest of the matched groups", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g1: "allowed", g2: "blocked" }),
      args: { to: "mom" },
      base: "allowed",
      run: identity,
    })
    expect(decided.access).toBe("blocked")
  })

  it("leaves the tool's level when no matched group has a level", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g2: "blocked" }),
      args: { to: "stranger" },
      base: "ask",
      run: identity,
    })
    expect(decided.access).toBe("ask")
    expect(decided.groups).toEqual([])
  })

  it("never lifts a blocked tool", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g1: "allowed" }),
      args: { to: "mom" },
      base: "blocked",
      run: identity,
    })
    expect(decided.access).toBe("blocked")
  })

  it("keeps the tool's level for a value it cannot read", async () => {
    for (const args of [
      {},
      { to: { $result: "x" } },
      { to: { a: 1 } },
      { to: null },
    ]) {
      const decided = await decideLevel({
        grouping: grouping({ g1: "allowed" }),
        args,
        base: "ask",
        run: identity,
      })
      expect(decided.access).toBe("ask")
    }
  })

  it("gives the strictest group level to a value or program that cannot be read", async () => {
    const unreadable = [
      { args: { to: { $result: "x" } }, run: identity },
      { args: { to: "[kept: abc]" }, run: identity },
      { args: { to: "mom" }, run: async () => null },
    ]

    for (const { args, run } of unreadable) {
      const blocking = await decideLevel({
        grouping: grouping({ g1: "ask", g2: "blocked" }),
        args,
        base: "allowed",
        run,
      })
      expect(blocking.access).toBe("blocked")
      const asking = await decideLevel({
        grouping: grouping({ g1: "allowed", g2: "ask" }),
        args,
        base: "allowed",
        run,
      })
      expect(asking.access).toBe("ask")
      expect(asking.unreadable).toBe(true)
      expect(asking.groups).toEqual([])
      // Nothing stricter than the tool's own: the tool's own.
      const own = await decideLevel({
        grouping: grouping({ g1: "allowed" }),
        args,
        base: "ask",
        run,
      })
      expect(own.access).toBe("ask")
      expect(own.unreadable).toBeUndefined()
    }
  })

  it("keeps the tool's level when the script fails", async () => {
    const decided = await decideLevel({
      grouping: grouping({ g1: "allowed" }),
      args: { to: "mom" },
      base: "ask",
      run: async () => null,
    })
    expect(decided.access).toBe("ask")
  })

  it("does not run a script while no group has a level", async () => {
    let ran = 0
    const decided = await decideLevel({
      grouping: grouping({}),
      args: { to: "mom" },
      base: "ask",
      run: async (_g, _w, v) => {
        ran++
        return v
      },
    })
    expect(decided.access).toBe("ask")
    expect(ran).toBe(0)
  })

  it("does nothing without a grouping", async () => {
    const decided = await decideLevel({
      grouping: undefined,
      args: { to: "mom" },
      base: "allowed",
      run: identity,
    })
    expect(decided).toEqual({ access: "allowed", groups: [], canonical: null })
  })
})

describe("decideLevel, one group per value", () => {
  const perValue = (levels: Record<string, ToolAccess>): GatewayGrouping => ({
    ...grouping(levels),
    perValue: true,
  })

  it("asks about a value no group decides yet, carrying its canonical id", async () => {
    let ran = 0
    const decided = await decideLevel({
      grouping: perValue({}),
      args: { to: "eve" },
      base: "ask",
      run: async (_g, _w, value) => {
        ran++
        return value
      },
    })

    // Not inert for want of levels: the program ran, and the ask may be
    // answered for "eve" alone.
    expect(ran).toBe(1)
    expect(decided).toEqual({
      access: "ask",
      groups: [],
      canonical: "eve",
      perValue: true,
    })
  })

  it("leaves a tool that does not ask as it is, running nothing", async () => {
    let ran = 0
    const decided = await decideLevel({
      grouping: perValue({}),
      args: { to: "eve" },
      base: "allowed",
      run: async (_g, _w, value) => {
        ran++
        return value
      },
    })
    expect(decided).toEqual({ access: "allowed", groups: [], canonical: null })
    expect(ran).toBe(0)
  })

  it("takes a matched group's level, allowed or blocked, as before", async () => {
    const allowed = await decideLevel({
      grouping: perValue({ g1: "allowed" }),
      args: { to: "mom" },
      base: "ask",
      run: identity,
    })
    expect(allowed.access).toBe("allowed")
    expect(allowed.groups.map((g) => g.id)).toEqual(["g1"])
    expect(allowed.perValue).toBeUndefined()

    const blocked = await decideLevel({
      grouping: perValue({ g2: "blocked" }),
      args: { to: "boss" },
      base: "ask",
      run: identity,
    })
    expect(blocked.access).toBe("blocked")
    expect(blocked.perValue).toBeUndefined()
  })

  it("gives a value in a group with no level for the token the tool's level, as per value", async () => {
    const decided = await decideLevel({
      grouping: perValue({ g1: "allowed" }),
      args: { to: "boss" },
      base: "ask",
      run: identity,
    })
    expect(decided).toMatchObject({
      access: "ask",
      canonical: "boss",
      perValue: true,
    })
  })

  it("applies a blocked group to a value it cannot read", async () => {
    for (const { args, run } of [
      { args: { to: { $result: "x" } }, run: identity },
      { args: { to: "mom" }, run: async () => null },
    ]) {
      const decided = await decideLevel({
        grouping: perValue({ g2: "blocked" }),
        args,
        base: "ask",
        run,
      })
      expect(decided.access).toBe("blocked")
      expect(decided.unreadable).toBe(true)
      expect(decided.perValue).toBeUndefined()
    }
  })

  it("never lifts a blocked tool", async () => {
    const decided = await decideLevel({
      grouping: perValue({ g1: "allowed" }),
      args: { to: "mom" },
      base: "blocked",
      run: identity,
    })
    expect(decided.access).toBe("blocked")
  })
})

describe("labelFor", () => {
  it("prefers the stored label, then the program", async () => {
    expect(await labelFor(grouping({}), "mom", identity)).toBe("Mom")
    expect(await labelFor(grouping({}), "boss", identity)).toBe("label:boss")
    expect(await labelFor(grouping({}), "other", identity)).toBe("label:other")
  })
})
