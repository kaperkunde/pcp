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
 *    text or a number. Missing, anything else, or unreadable (a result
 *    handle, a secret placeholder) matches no group: `base`.
 * 4. The `canonical` program turns it into its canonical id. Any failure
 *    (it throws, runs out of time, returns no string, a call it made was
 *    refused or failed): `base`.
 * 5. The groups whose values hold that id, exactly, each at the level the
 *    token's own, else all tokens', gives it; a group with none is inert.
 * 6. No such group: `base`. Otherwise the strictest of those levels, in
 *    place of `base`.
 */

/** A tool's grouping with the token's level for each group that has one. */
export type GatewayGrouping = Grouping & { levels: Map<string, ToolAccess> }

export type LevelDecision = {
  access: ToolAccess
  /** The groups the level came from; none when it is the tool's own. */
  groups: Array<{ id: string; name: string; access: ToolAccess }>
  /** The canonical id, when the call's value was read and made one. */
  canonical: string | null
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
    return at
  }

  return typeof at === "number" && Number.isFinite(at) ? String(at) : null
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

  // Nothing to decide by while no group has a level.
  if (grouping.levels.size === 0) {
    return own
  }

  const value = readArgument(args, grouping.argument)

  if (value === null) {
    return own
  }

  const canonical = await run(grouping, "canonical", value)

  if (canonical === null) {
    return own
  }

  const matched = groupsHolding(grouping, canonical).flatMap((group) => {
    const access = grouping.levels.get(group.id)
    return access ? [{ id: group.id, name: group.name, access }] : []
  })

  if (matched.length === 0) {
    return { ...own, canonical }
  }

  const access = matched.reduce<ToolAccess>(
    (strictest, group) =>
      STRICTNESS[group.access] > STRICTNESS[strictest]
        ? group.access
        : strictest,
    matched[0]!.access,
  )

  return { access, groups: matched, canonical }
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
