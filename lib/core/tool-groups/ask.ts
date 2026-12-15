import type { GroupAsk } from "../permissions"

import { labelFor, type GatewayGrouping, type LevelDecision } from "./decide"
import { checkGroupValue, cleanLabel } from "./rows"
import type { ScriptRunner } from "./run"

/**
 * What a request for a call of a grouped tool carries when its level asks
 * (#232), for the gateway's calls and a wrapper's inner ones alike: the
 * groups that asked; that the value could not be read; or, under a
 * per-value grouping, the value no group decided, which the owner may
 * answer for alone. Null when the ask is the tool's own and nothing more.
 */
export async function groupAskOf(
  grouping: GatewayGrouping,
  decided: LevelDecision,
  run: ScriptRunner,
): Promise<GroupAsk | null> {
  if (decided.access !== "ask") {
    return null
  }

  if (decided.unreadable) {
    return {
      groups: [],
      canonical: null,
      label: null,
      unreadable: true,
      argument: grouping.argument,
    }
  }

  if (decided.canonical === null) {
    return null
  }

  if (decided.groups.length > 0) {
    return {
      groups: decided.groups.map(({ id, name }) => ({ id, name })),
      canonical: decided.canonical,
      label: await labelFor(grouping, decided.canonical, run),
      argument: grouping.argument,
    }
  }

  if (!decided.perValue || !storable(decided.canonical)) {
    return null
  }

  return {
    groups: [],
    canonical: decided.canonical,
    label: cleanLabel(await labelFor(grouping, decided.canonical, run)),
    argument: grouping.argument,
    perValue: { groupingId: grouping.id },
  }
}

/** Whether a group could hold the id as it is (rows.ts checkGroupValue). */
function storable(canonical: string): boolean {
  try {
    checkGroupValue(canonical)
    return true
  } catch {
    return false
  }
}
