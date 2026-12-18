import type { ToolAccess } from "../constants"
import { parsePointer } from "../openapi/patch"

import { GROUP_SCRIPT_TIMEOUT_MS, MAX_GROUP_CALL_VALUES } from "./limits"
import {
  effectiveGroupLevel,
  groupsHolding,
  type GroupLevels,
  type Grouping,
} from "./rows"
import type { ScriptRunner } from "./run"

/**
 * What level a call of a grouped tool gets (#232, lists #246). Pure but for
 * the programs it runs through `run`; framework-free, nothing from the
 * request.
 *
 * 1. `base` is the tool's level as the gateway worked it out (the token's
 *    own, else all tokens', else ask, an allowance lifting ask to allowed).
 * 2. No grouping: `base`. A Blocked tool stays blocked: groups never lift.
 * 3. The values at the grouping's arguments (one JSON Pointer or several,
 *    as a mail's /to, /cc and /bcc) in the call's checked arguments: text
 *    or a number is one value, and a list is each of its items, every one
 *    text or a number. An argument that is missing (or null), or an empty
 *    list, has no values. Anything else, at an argument or as one item of a
 *    list (a result handle, a secret or a kept-value placeholder, an
 *    object, a list in a list), makes the whole call "unreadable", below;
 *    so do more than MAX_GROUP_CALL_VALUES values in all, never decided by
 *    the first of them.
 * 4. No value at all: `base`.
 * 5. The `canonical` program turns each value into its canonical id, once
 *    per distinct value, one at a time, the runs sharing one run's time
 *    (GROUP_SCRIPT_TIMEOUT_MS). Any failure for any value (it throws, runs
 *    out of time, returns no string, a call it made was refused or failed,
 *    the run was busy or refused by the gate) makes the call "unreadable"
 *    too. An id is exactly what the program returned.
 * 6. Each id's level: the strictest of the groups whose values hold it,
 *    exactly, each at the level the token's own, else all tokens', gives
 *    it (a group with none is inert, and a grouping none of whose groups
 *    has a level is inert); with no such group the id is "undecided" and
 *    takes `base`.
 * 7. The call's level is the strictest of its ids' levels: it runs without
 *    asking only if every value is allowed, is Blocked if any one is, and
 *    otherwise asks.
 *
 * A per-value grouping (`perValue`) is never inert for want of levels: an
 * undecided id gets `base`, and where that is the call's level and no
 * group gave it, the decision says so (`perValue`, with the ids in
 * `undecided`), so that an ask can offer the owner an answer for those
 * values alone (writeValueGroup). Everything else is as above.
 *
 * Unreadable (an assistant could otherwise steer a call past a group by
 * making one of its values unreadable): if any group has a level stricter
 * than `base`, the call gets the strictest such level (Blocked refuses, Ask
 * asks, with no group to answer for); otherwise `base`.
 */

/** A tool's grouping with the token's level for each group that has one. */
export type GatewayGrouping = Grouping & { levels: Map<string, ToolAccess> }

export type LevelDecision = {
  access: ToolAccess
  /** The groups the level came from; none when it is the tool's own. */
  groups: Array<{ id: string; name: string; access: ToolAccess }>
  /**
   * The canonical id, when the call's values were read and all made the
   * same one (a single value, or a list of one person's spellings); null
   * when they made several, or none.
   */
  canonical: string | null
  /** The ids in the groups the level came from, each once (#246). */
  inGroups?: string[]
  /**
   * The ids no group with a level decided, each once, when the tool's own
   * level they take is the call's level (#246).
   */
  undecided?: string[]
  /** A value could not be read or made an id, and a group's level was applied. */
  unreadable?: boolean
  /**
   * A per-value grouping's values that no group with a level decided (in
   * `undecided`), and no group gave the level: it is `base`, and an ask may
   * be answered for those values alone.
   */
  perValue?: boolean
}

const STRICTNESS: Record<ToolAccess, number> = {
  allowed: 0,
  ask: 1,
  blocked: 2,
}

function stricter(a: ToolAccess, b: ToolAccess): ToolAccess {
  return STRICTNESS[b] > STRICTNESS[a] ? b : a
}

/** The grouping with the token's resolved level for each of its groups. */
export function withLevels(
  grouping: Grouping,
  levels: GroupLevels,
): GatewayGrouping {
  const resolved = new Map<string, ToolAccess>()

  for (const group of grouping.groups) {
    const level = effectiveGroupLevel(levels, group.id)

    if (level) {
      resolved.set(group.id, level)
    }
  }

  return { ...grouping, levels: resolved }
}

const KEPT_PLACEHOLDER = /\[kept: [^\]]+\]/

/** Whether the text holds a kept value's placeholder (#208). */
export function holdsKeptPlaceholder(text: string): boolean {
  return KEPT_PLACEHOLDER.test(text)
}

/**
 * What is at a JSON Pointer in the arguments, or undefined where nothing
 * is (a step into text, a number or a missing key, a list's step that is
 * not an index, a pointer that does not parse).
 */
function valueAt(args: Record<string, unknown>, pointer: string): unknown {
  let tokens: string[]

  try {
    tokens = parsePointer(pointer)
  } catch {
    return undefined
  }

  let at: unknown = args

  for (const token of tokens) {
    if (at === null || typeof at !== "object") {
      return undefined
    }

    at = Array.isArray(at)
      ? /^(0|[1-9]\d*)$/.test(token)
        ? at[Number(token)]
        : undefined
      : Object.hasOwn(at, token)
        ? (at as Record<string, unknown>)[token]
        : undefined
  }

  return at
}

/** One value as text: text or a finite number, else null. */
function valueText(value: unknown): string | null {
  if (typeof value === "string") {
    // A kept value to be put back later (#208) cannot be read as it is.
    return KEPT_PLACEHOLDER.test(value) ? null : value
  }

  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : null
}

/**
 * The values at the grouping's arguments, as text, in order (#246): text or
 * a number is one, a list each of its items; a missing (or null) argument
 * and an empty list none. Null, "unreadable", when anything there is not
 * text or a number (a list's item included) or there are more than
 * MAX_GROUP_CALL_VALUES.
 */
export function readValues(
  args: Record<string, unknown>,
  pointers: readonly string[],
): string[] | null {
  const values: string[] = []

  for (const pointer of pointers) {
    const at = valueAt(args, pointer)

    if (at === undefined || at === null) {
      continue
    }

    for (const item of Array.isArray(at) ? at : [at]) {
      const text = valueText(item)

      if (text === null || values.length >= MAX_GROUP_CALL_VALUES) {
        return null
      }

      values.push(text)
    }
  }

  return values
}

/** The text or number at one JSON Pointer, as text, or null. */
export function readArgument(
  args: Record<string, unknown>,
  pointer: string,
): string | null {
  return valueText(valueAt(args, pointer))
}

/**
 * The level of a call whose value PCP cannot read (see above): the
 * strictest group level above `base`, if any group has one, else `base`.
 * Also a run's declaration (code/declared.ts) that leaves any grouped
 * argument free: its calls may have any value there.
 */
export function unreadableLevel(
  grouping: GatewayGrouping,
  base: ToolAccess,
): LevelDecision {
  const own: LevelDecision = { access: base, groups: [], canonical: null }

  if (base === "blocked") {
    return own
  }

  const strictest = [...grouping.levels.values()].reduce<ToolAccess>(
    stricter,
    base,
  )

  return strictest === base
    ? own
    : { access: strictest, groups: [], canonical: null, unreadable: true }
}

/** The level a call gets, and the groups that gave it (see above). */
export async function decideLevel({
  grouping,
  args,
  base,
  run,
}: {
  grouping: GatewayGrouping | undefined
  args: Record<string, unknown>
  base: ToolAccess
  run: ScriptRunner
}): Promise<LevelDecision> {
  const own: LevelDecision = { access: base, groups: [], canonical: null }

  if (!grouping || base === "blocked") {
    return own
  }

  // Nothing to decide by while no group has a level, unless the grouping
  // is per value and the call would ask: then the ask is about its values.
  if (grouping.levels.size === 0 && (!grouping.perValue || base !== "ask")) {
    return own
  }

  // A value PCP cannot read, or an id it cannot make, is never a way past
  // a stricter group: the strictest level of any group applies.
  const unreadable = (): LevelDecision => unreadableLevel(grouping, base)
  const values = readValues(args, grouping.arguments)

  if (values === null) {
    return unreadable()
  }

  if (values.length === 0) {
    return own
  }

  // One run per distinct value, one at a time, sharing one run's time.
  const deadline = Date.now() + GROUP_SCRIPT_TIMEOUT_MS
  const ids: string[] = []

  for (const value of new Set(values)) {
    const id = await run(grouping, "canonical", value, {
      timeoutMs: deadline - Date.now(),
    })

    if (id === null) {
      return unreadable()
    }

    if (!ids.includes(id)) {
      ids.push(id)
    }
  }

  const each = ids.map((id) => ({
    id,
    matched: groupsHolding(grouping, id).flatMap((group) => {
      const access = grouping.levels.get(group.id)
      return access ? [{ id: group.id, name: group.name, access }] : []
    }),
  }))
  const undecided = each
    .filter((entry) => entry.matched.length === 0)
    .map((entry) => entry.id)
  const access = each
    .flatMap((entry) => entry.matched.map((group) => group.access))
    .reduce<ToolAccess>(
      stricter,
      undecided.length > 0 ? base : each[0]!.matched[0]!.access,
    )

  // Only the groups that gave the level: an Always allow or a Block answers
  // for those, never for a group that allowed the call.
  const groups: LevelDecision["groups"] = []
  const inGroups: string[] = []

  for (const entry of each) {
    const giving = entry.matched.filter((group) => group.access === access)

    if (giving.length > 0) {
      inGroups.push(entry.id)
    }

    for (const group of giving) {
      if (!groups.some((found) => found.id === group.id)) {
        groups.push(group)
      }
    }
  }

  const atBase = base === access ? undecided : []

  return {
    access,
    groups,
    canonical: ids.length === 1 ? ids[0]! : null,
    ...(inGroups.length > 0 ? { inGroups } : {}),
    ...(atBase.length > 0 ? { undecided: atBase } : {}),
    ...(grouping.perValue && atBase.length > 0 && groups.length === 0
      ? { perValue: true }
      : {}),
  }
}

/**
 * The name to show for a canonical id: the one stored beside the value in a
 * group that holds it, else what the grouping's `label` program makes of it,
 * else null (the page shows the id). Best effort, never refuses a call.
 */
export async function labelFor(
  grouping: Grouping,
  canonical: string,
  run: ScriptRunner,
  budget?: { timeoutMs: number },
): Promise<string | null> {
  for (const group of groupsHolding(grouping, canonical)) {
    const stored = group.values.find((value) => value.id === canonical)?.label

    if (stored) {
      return stored
    }
  }

  return run(grouping, "label", canonical, budget)
}
