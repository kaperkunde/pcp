import type { ToolAccess } from "../constants"
import { parsePointer } from "../openapi/patch"

import {
  effectiveGroupLevel,
  groupsHolding,
  type GroupLevels,
  type Grouping,
} from "./rows"
import type { ScriptRunner } from "./run"

/**
 * What level a call of a grouped tool gets (#232). Pure but for the
 * program it runs through `run`; framework-free, nothing from the request.
 *
 * 1. `base` is the tool's level as the gateway worked it out (the token's
 *    own, else all tokens', else ask, an allowance lifting ask to allowed).
 * 2. No grouping: `base`. A Blocked tool stays blocked: groups never lift.
 * 3. The value at the grouping's argument in the call's checked arguments:
 *    text or a number. Missing: `base`. Present but unreadable now (a result
 *    handle, a secret or a kept-value placeholder, anything but text or a
 *    number) is "unreadable", below.
 * 4. The `canonical` program turns it into its canonical id. Any failure
 *    (it throws, runs out of time, returns no string, a call it made was
 *    refused or failed, the run was busy or refused by the gate) is
 *    "unreadable" too. The id is exactly what the program returned.
 * 5. The groups whose values hold that id, exactly, each at the level the
 *    token's own, else all tokens', gives it; a group with none is inert,
 *    and a grouping none of whose groups has a level is inert.
 * 6. No such group: `base`. Otherwise the strictest of those levels, in
 *    place of `base`.
 *
 * A per-value grouping (`perValue`) is never inert for want of levels: a
 * value no group with a level decides gets `base`, and the decision says
 * so (`perValue`, with the canonical id), so that an ask can offer the
 * owner an answer for that value alone (writeValueGroup). Everything else
 * is as above.
 *
 * Unreadable (an assistant could otherwise steer a call past a group by
 * making its value unreadable): if any group has a level stricter than
 * `base`, the call gets the strictest such level (Blocked refuses, Ask
 * asks, with no group to answer for); otherwise `base`.
 */

/** A tool's grouping with the token's level for each group that has one. */
export type GatewayGrouping = Grouping & { levels: Map<string, ToolAccess> }

export type LevelDecision = {
  access: ToolAccess
  /** The groups the level came from; none when it is the tool's own. */
  groups: Array<{ id: string; name: string; access: ToolAccess }>
  /** The canonical id, when the call's value was read and made one. */
  canonical: string | null
  /** The value could not be read or made an id, and a group's level was applied. */
  unreadable?: boolean
  /**
   * A per-value grouping's value that no group with a level decided: the
   * level is `base`, and an ask may be answered for `canonical` alone.
   */
  perValue?: boolean
}

const STRICTNESS: Record<ToolAccess, number> = {
  allowed: 0,
  ask: 1,
  blocked: 2,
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

/** The text or number at a JSON Pointer in the arguments, as text, or null. */
export function readArgument(
  args: Record<string, unknown>,
  pointer: string,
): string | null {
  let tokens: string[]

  try {
    tokens = parsePointer(pointer)
  } catch {
    return null
  }

  let at: unknown = args

  for (const token of tokens) {
    if (at === null || typeof at !== "object") {
      return null
    }

    at = Array.isArray(at)
      ? /^(0|[1-9]\d*)$/.test(token)
        ? at[Number(token)]
        : undefined
      : Object.hasOwn(at, token)
        ? (at as Record<string, unknown>)[token]
        : undefined
  }

  if (typeof at === "string") {
    // A kept value to be put back later (#208) cannot be read as it is.
    return KEPT_PLACEHOLDER.test(at) ? null : at
  }

  return typeof at === "number" && Number.isFinite(at) ? String(at) : null
}

/** The text at the pointer even if it is a placeholder, or null. */
export function rawArgument(
  args: Record<string, unknown>,
  pointer: string,
): string | null {
  try {
    let at: unknown = args

    for (const token of parsePointer(pointer)) {
      at =
        at !== null && typeof at === "object"
          ? (at as Record<string, unknown>)[token]
          : undefined
    }

    return typeof at === "string" ? at : null
  } catch {
    return null
  }
}

/** Whether the call has a value at the pointer at all. */
function hasArgument(args: Record<string, unknown>, pointer: string): boolean {
  try {
    let at: unknown = args

    for (const token of parsePointer(pointer)) {
      if (at === null || typeof at !== "object") {
        return false
      }

      at = (at as Record<string, unknown>)[token]
    }

    return at !== undefined && at !== null
  } catch {
    return false
  }
}

/**
 * The level of a call whose value PCP cannot read (see above): the
 * strictest group level above `base`, if any group has one, else `base`.
 * Also a run's declaration (code/declared.ts) that leaves the grouped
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
    (found, level) => (STRICTNESS[level] > STRICTNESS[found] ? level : found),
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
  // is per value and the call would ask: then the ask is about its value.
  if (grouping.levels.size === 0 && (!grouping.perValue || base !== "ask")) {
    return own
  }

  // A value PCP cannot read, or an id it cannot make, is never a way past
  // a stricter group: the strictest level of any group applies.
  const unreadable = (): LevelDecision => unreadableLevel(grouping, base)
  const value = readArgument(args, grouping.argument)

  if (value === null) {
    return hasArgument(args, grouping.argument) ? unreadable() : own
  }

  const canonical = await run(grouping, "canonical", value)

  if (canonical === null) {
    return unreadable()
  }

  const matched = groupsHolding(grouping, canonical).flatMap((group) => {
    const access = grouping.levels.get(group.id)
    return access ? [{ id: group.id, name: group.name, access }] : []
  })

  if (matched.length === 0) {
    return grouping.perValue
      ? { ...own, canonical, perValue: true }
      : { ...own, canonical }
  }

  const access = matched.reduce<ToolAccess>(
    (strictest, group) =>
      STRICTNESS[group.access] > STRICTNESS[strictest]
        ? group.access
        : strictest,
    matched[0]!.access,
  )

  // Only the groups that gave the level: an Always allow or a Block answers
  // for those, never for a group that allowed the call.
  return {
    access,
    groups: matched.filter((group) => group.access === access),
    canonical,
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
): Promise<string | null> {
  for (const group of groupsHolding(grouping, canonical)) {
    const stored = group.values.find((value) => value.id === canonical)?.label

    if (stored) {
      return stored
    }
  }

  return run(grouping, "label", canonical)
}
