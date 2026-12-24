import { describe, expect, it } from "vitest"

import type { ToolAccess } from "../constants"
import {
  decideLevel,
  labelFor,
  readArgument,
  readValues,
  type GatewayGrouping,
} from "./decide"
import { GROUP_SCRIPT_TIMEOUT_MS, MAX_GROUP_CALL_VALUES } from "./limits"
import type { ScriptRunner } from "./run"

const grouping = (
  levels: Record<string, ToolAccess>,
  argument = "/to",
): GatewayGrouping => ({
  id: "gr",
  serverId: "s",
  tool: "send",
  arguments: [argument],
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
      undecided: ["eve"],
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

describe("decideLevel, lists and several arguments (#246)", () => {
  const mail = (
    levels: Record<string, ToolAccess>,
    extra: Partial<GatewayGrouping> = {},
  ): GatewayGrouping => ({
    ...grouping(levels),
    arguments: ["/to", "/cc", "/bcc"],
    groups: [
      { id: "g1", name: "Family", values: [{ id: "mom", label: "Mom" }] },
      { id: "g2", name: "Spam", values: [{ id: "spam", label: null }] },
      { id: "g3", name: "Work", values: [{ id: "boss", label: null }] },
    ],
    ...extra,
  })
  const lower: ScriptRunner = async (_g, which, value) =>
    which === "canonical" ? value.trim().toLowerCase() : value

  it("reads each item of a list as its own value, across every argument", () => {
    expect(
      readValues({ to: ["a", 2], cc: "b", bcc: [] }, ["/to", "/cc", "/bcc"]),
    ).toEqual(["a", "2", "b"])
    // Missing, null and empty lists have no values.
    expect(readValues({ cc: null }, ["/to", "/cc", "/bcc"])).toEqual([])
    // One item PCP cannot read makes the whole call unreadable.
    for (const item of [
      { $result: "r1" },
      { $secret: "pw" },
      "[kept: abc-123]",
      { name: "Mom", email: "mom" },
      ["nested"],
      null,
      true,
    ]) {
      expect(readValues({ to: ["mom", item] }, ["/to"])).toBeNull()
    }
  })

  it("runs unasked only when every value is allowed", async () => {
    const all = await decideLevel({
      grouping: mail({ g1: "allowed", g3: "allowed" }),
      args: { to: ["Mom"], cc: ["boss "] },
      base: "ask",
      run: lower,
    })
    expect(all.access).toBe("allowed")
    expect(all.groups.map((g) => g.id)).toEqual(["g1", "g3"])
    expect(all.canonical).toBeNull()

    // One recipient in no group keeps the tool's own ask.
    const one = await decideLevel({
      grouping: mail({ g1: "allowed" }),
      args: { to: ["mom"], bcc: ["stranger"] },
      base: "ask",
      run: lower,
    })
    expect(one.access).toBe("ask")
    expect(one.groups).toEqual([])
    expect(one.undecided).toEqual(["stranger"])
    expect(one.perValue).toBeUndefined()
  })

  it("blocks a mixed list of allowed and blocked values, by the blocked group alone", async () => {
    for (const args of [
      { to: ["mom", "spam"] },
      { to: ["mom"], bcc: ["spam"] },
      { to: "mom", cc: ["spam", "boss"] },
    ]) {
      const decided = await decideLevel({
        grouping: mail({ g1: "allowed", g2: "blocked", g3: "allowed" }),
        args,
        base: "allowed",
        run: lower,
      })
      expect(decided.access).toBe("blocked")
      expect(decided.groups.map((g) => g.id)).toEqual(["g2"])
      expect(decided.inGroups).toEqual(["spam"])
    }
  })

  it("never lets one unreadable item through a stricter group", async () => {
    for (const item of [
      { $result: "r1" },
      { $secret: "pw" },
      "[kept: abc-123]",
      { email: "mom" },
    ]) {
      const decided = await decideLevel({
        grouping: mail({ g1: "allowed", g2: "blocked" }),
        args: { to: ["mom"], cc: [item] },
        base: "allowed",
        run: lower,
      })
      expect(decided).toEqual({
        access: "blocked",
        groups: [],
        canonical: null,
        unreadable: true,
      })
    }

    // A program that fails on any one item is the same.
    const failing = await decideLevel({
      grouping: mail({ g1: "allowed", g3: "ask" }),
      args: { to: ["mom", "boss", "x"] },
      base: "allowed",
      run: async (_g, _w, value) => (value === "x" ? null : value),
    })
    expect(failing.access).toBe("ask")
    expect(failing.unreadable).toBe(true)
  })

  it("matches nothing for an empty or missing list, keeping the tool's level", async () => {
    let ran = 0
    for (const args of [{}, { to: [] }, { to: [], cc: null }]) {
      const decided = await decideLevel({
        grouping: mail({ g1: "allowed", g2: "blocked" }),
        args,
        base: "ask",
        run: async (_g, _w, value) => {
          ran++
          return value
        },
      })
      expect(decided).toEqual({ access: "ask", groups: [], canonical: null })
    }
    expect(ran).toBe(0)
  })

  it("reads a call with more values than the bound as unreadable, never by its first ones", async () => {
    let ran = 0
    const count = async (_g: unknown, _w: unknown, value: string) => {
      ran++
      return value
    }
    const many = Array.from(
      { length: MAX_GROUP_CALL_VALUES },
      (_, i) => `p${i}`,
    )
    const atBound = await decideLevel({
      grouping: mail({ g1: "allowed", g2: "blocked" }),
      args: { to: many },
      base: "allowed",
      run: count,
    })
    expect(atBound.access).toBe("allowed")
    expect(ran).toBe(MAX_GROUP_CALL_VALUES)

    ran = 0
    const over = await decideLevel({
      grouping: mail({ g1: "allowed", g2: "blocked" }),
      // Over the bound across the arguments together.
      args: { to: many, cc: ["mom"] },
      base: "allowed",
      run: count,
    })
    expect(over.access).toBe("blocked")
    expect(over.unreadable).toBe(true)
    expect(ran).toBe(0)
  })

  it("runs the program once per distinct value, one at a time, within one run's time", async () => {
    const budgets: number[] = []
    let running = 0
    const decided = await decideLevel({
      grouping: mail({ g1: "allowed" }),
      args: { to: ["Mom", "mom", "MOM"], cc: ["Mom"] },
      base: "ask",
      run: async (_g, _w, value, budget) => {
        expect(running).toBe(0)
        running++
        budgets.push(budget!.timeoutMs)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running--
        return value.toLowerCase()
      },
    })
    // Three spellings, one person: one id, reused for the call.
    expect(budgets).toHaveLength(3)
    expect(budgets[0]).toBeLessThanOrEqual(GROUP_SCRIPT_TIMEOUT_MS)
    expect(budgets[2]).toBeLessThan(budgets[0]!)
    expect(decided.access).toBe("allowed")
    expect(decided.canonical).toBe("mom")
  })

  it("asks per value about every value no group decides, and only those", async () => {
    const decided = await decideLevel({
      grouping: mail({ g1: "allowed" }, { perValue: true }),
      args: { to: ["mom", "Eve"], cc: ["bob", "eve"] },
      base: "ask",
      run: lower,
    })
    expect(decided).toEqual({
      access: "ask",
      groups: [],
      canonical: null,
      undecided: ["eve", "bob"],
      perValue: true,
    })
  })

  it("says when a group and values no group decides both ask", async () => {
    const decided = await decideLevel({
      grouping: mail({ g3: "ask" }, { perValue: true }),
      args: { to: ["boss", "eve"] },
      base: "ask",
      run: lower,
    })
    expect(decided.access).toBe("ask")
    expect(decided.groups.map((g) => g.id)).toEqual(["g3"])
    expect(decided.inGroups).toEqual(["boss"])
    expect(decided.undecided).toEqual(["eve"])
    expect(decided.perValue).toBeUndefined()
  })
})

describe("labelFor", () => {
  it("prefers the stored label, then the program", async () => {
    expect(await labelFor(grouping({}), "mom", identity)).toBe("Mom")
    expect(await labelFor(grouping({}), "boss", identity)).toBe("label:boss")
    expect(await labelFor(grouping({}), "other", identity)).toBe("label:other")
  })
})
