import type { GroupAsk } from "../permissions"

import { labelFor, type GatewayGrouping, type LevelDecision } from "./decide"
import { GROUP_SCRIPT_TIMEOUT_MS } from "./limits"
import { checkGroupValue, cleanLabel, type Grouping } from "./rows"
import type { ScriptRunner } from "./run"

/**
 * What a request for a call of a grouped tool carries when its level asks
 * (#232, lists #246), for the gateway's calls and a wrapper's inner ones
 * alike: the groups that asked and the values in them; that a value could
 * not be read; or, under a per-value grouping, the values no group decided,
 * which the owner may answer for alone. Where both a group and values no
 * group decides ask, it says so (`mixed`): answered for this call only.
 * Null when the ask is the tool's own and nothing more.
 */
export async function groupAskOf(
  grouping: GatewayGrouping,
  decided: LevelDecision,
  run: ScriptRunner,
): Promise<GroupAsk | null> {
  if (decided.access !== "ask") {
    return null
  }

  const where = askArguments(grouping)

  if (decided.unreadable) {
    return {
      groups: [],
      canonical: null,
      label: null,
      unreadable: true,
      ...where,
    }
  }

  const inGroups = decided.inGroups ?? []
  const undecided = decided.undecided ?? []
  const fromGroups = decided.groups.length > 0

  if (!fromGroups && (!decided.perValue || !undecided.every(storable))) {
    return null
  }

  // The names shown for the values, sharing one run's time as their ids did.
  const deadline = Date.now() + GROUP_SCRIPT_TIMEOUT_MS
  const named = async (ids: string[]) => {
    const values: Array<{ canonical: string; label: string | null }> = []

    for (const canonical of ids) {
      values.push({
        canonical,
        label: cleanLabel(
          await labelFor(grouping, canonical, run, {
            timeoutMs: deadline - Date.now(),
          }),
        ),
      })
    }

    return values
  }
  const values = await named(fromGroups ? inGroups : undecided)
  const single =
    decided.canonical !== null &&
    values.length === 1 &&
    values[0]!.canonical === decided.canonical
      ? values[0]!
      : null
  const base = {
    groups: decided.groups.map(({ id, name }) => ({ id, name })),
    canonical: decided.canonical,
    label: single?.label ?? null,
    values,
    ...where,
  }

  if (fromGroups && undecided.length > 0) {
    return { ...base, undecided: await named(undecided), mixed: true }
  }

  return fromGroups ? base : { ...base, perValue: { groupingId: grouping.id } }
}

/** The grouping's arguments as a request keeps them: the first, and all. */
export function askArguments(
  grouping: Pick<Grouping, "arguments">,
): Pick<GroupAsk, "argument" | "arguments"> {
  return {
    argument: grouping.arguments[0]!,
    ...(grouping.arguments.length > 1
      ? { arguments: [...grouping.arguments] }
      : {}),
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
