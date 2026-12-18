import type { VaultContext } from "../context"
import { invalid, PcpError } from "../errors"

import { MAX_GROUPS_PER_TOOL, MAX_SCRIPTED_VALUES_PER_SAVE } from "./limits"
import {
  checkGroupingInput,
  cleanLabel,
  groupingBasis,
  pointersOf,
  readGrouping,
  saveGrouping,
  type Grouping,
  type GroupingInput,
} from "./rows"
import { scriptRunner, type ScriptEnv, type ScriptRunner } from "./run"

/**
 * Who writes a tool's groups (#232): the owner on the server's page, and an
 * assistant's proposal the owner agrees to. Neither sets a level: those are
 * the token's page's.
 */

/** A grouping as a proposal states it: the values are canonical ids. */
export type ProposedGrouping = {
  /**
   * The argument's JSON Pointer, or several (#246): a list only when there
   * are more than one, so a proposal made before reads as it was.
   */
  argument: string | string[]
  canonical: string
  label: string
  calls: string[]
  /**
   * One group per value (Grouping `perValue`); left out by a proposal made
   * before it existed, which reads as false.
   */
  perValue?: boolean
  groups: Array<{ name: string; values: string[] }>
}

/**
 * An assistant's proposal, as the request keeps it: shown to the owner in
 * full beside what the tool has now, and written only as shown, to the
 * grouping as it was (`basis`).
 */
export type ToolGroupsChangeAsk = {
  serverId: string
  serverName: string
  tool: string
  /** groupingBasis of the tool's grouping when the owner was asked. */
  basis: string
  proposed: ProposedGrouping
}

/** What the owner is shown of one, worked out when the page is read. */
export type ToolGroupsShown = {
  title: string
  lines: string[]
  serverName: string
  tool: string
  proposed: ProposedGrouping
  /** The tool's groups now, to read beside it; null when it has none. */
  current: ProposedGrouping | null
  /**
   * The groups your answers made one per value, which the proposal keeps
   * as they are (not in `current`).
   */
  valueGroups: number
  /** The tool's groups changed since it was proposed: nothing will be written. */
  moved: boolean
}

/** One pointer as itself, several as a list: how a proposal states them. */
function argumentOf(pointers: string[]): string | string[] {
  return pointers.length === 1 ? pointers[0]! : pointers
}

/** The pointers a grouping or proposal is decided by, as words to show. */
export function argumentWords(argument: string | readonly string[]): string {
  const pointers = pointersOf(argument)

  return pointers.length === 1
    ? `its ${pointers[0]} argument`
    : `its ${pointers.slice(0, -1).join(", ")} and ${pointers.at(-1)} arguments, every value in each`
}

function proposedOf(grouping: Grouping): ProposedGrouping {
  return {
    argument: argumentOf(grouping.arguments),
    canonical: grouping.canonical,
    label: grouping.label,
    calls: grouping.calls,
    perValue: grouping.perValue === true,
    groups: grouping.groups
      .filter((group) => !group.valueGroup)
      .map((group) => ({
        name: group.name,
        values: group.values.map((value) => value.id),
      })),
  }
}

/** The proposal checked, as an assistant may send it: throws what is wrong. */
export async function checkProposal(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  proposed: ProposedGrouping,
): Promise<ProposedGrouping> {
  if (proposed.groups.length > MAX_GROUPS_PER_TOOL) {
    throw invalid(`A tool has ${MAX_GROUPS_PER_TOOL} groups at most.`)
  }

  const checked = await checkGroupingInput(ctx, serverId, tool, {
    argument: proposed.argument,
    canonical: proposed.canonical,
    label: proposed.label,
    calls: proposed.calls,
    perValue: proposed.perValue === true,
    groups: proposed.groups.map((group) => ({
      name: group.name,
      values: group.values.map((id) => ({ id })),
    })),
  })

  return {
    argument: argumentOf(checked.arguments),
    canonical: checked.canonical,
    label: checked.label,
    calls: checked.calls,
    perValue: checked.perValue === true,
    groups: checked.groups.map((group) => ({
      name: group.name,
      values: group.values.map((value) => value.id),
    })),
  }
}

/** The request for a proposal: what the tool's groups are now is its basis. */
export async function proposeToolGroups(
  ctx: VaultContext,
  server: { id: string; name: string },
  tool: string,
  proposed: ProposedGrouping,
): Promise<ToolGroupsChangeAsk> {
  const checked = await checkProposal(ctx, server.id, tool, proposed)

  return {
    serverId: server.id,
    serverName: server.name,
    tool,
    basis: groupingBasis(ctx, await readGrouping(ctx, server.id, tool)),
    proposed: checked,
  }
}

/** What the owner is shown of a proposal: all of it, and what is there now. */
export async function showToolGroupsChange(
  ctx: VaultContext,
  ask: ToolGroupsChangeAsk,
): Promise<ToolGroupsShown> {
  const current = await readGrouping(ctx, ask.serverId, ask.tool)

  return {
    title: `Set the groups of ${ask.serverName}/${ask.tool}?`,
    lines: [
      `The assistant proposes groups for ${ask.serverName}/${ask.tool}, decided by ${argumentWords(ask.proposed.argument)}.`,
      "Where an argument is a list, each of its items counts on its own, and a call takes the strictest level among all its values: it runs without asking only if every value is allowed.",
      ...(ask.proposed.perValue
        ? [
            "It asks about each value separately: a call whose value no group decides asks you, and you can answer for that value alone, which makes a group of it.",
          ]
        : []),
      "Nothing about levels is set here: each group follows the tool's level until you give it one, on the token's page.",
      "Both programs run on your machine when a call needs them, and may call only the Read tools listed below, of this server. Read them before you agree.",
    ],
    serverName: ask.serverName,
    tool: ask.tool,
    proposed: ask.proposed,
    current: current ? proposedOf(current) : null,
    valueGroups:
      current?.groups.filter((group) => group.valueGroup).length ?? 0,
    moved: groupingBasis(ctx, current) !== ask.basis,
  }
}

/** The names made for values a save adds, a few at a time. */
async function labelsFor(
  run: ScriptRunner,
  grouping: Pick<Grouping, "serverId" | "calls" | "canonical" | "label">,
  ids: string[],
): Promise<Map<string, string | null>> {
  const labels = new Map<string, string | null>()

  for (const id of ids.slice(0, MAX_SCRIPTED_VALUES_PER_SAVE)) {
    labels.set(id, cleanLabel(await run(grouping, "label", id)))
  }

  return labels
}

/**
 * The owner's yes to a proposal: written as it was shown, to the grouping as
 * it was, or nothing. A value the tool's groups already hold keeps its name;
 * a new one gets its name from the grouping's `label` program, as far as a
 * save runs it. A group by the same name keeps its levels; no level is set.
 */
export async function applyToolGroupsChange(
  ctx: VaultContext,
  ask: ToolGroupsChangeAsk,
  scripts: ScriptEnv,
): Promise<string> {
  const current = await readGrouping(ctx, ask.serverId, ask.tool)

  if (groupingBasis(ctx, current) !== ask.basis) {
    throw new PcpError(
      "state",
      `The groups of ${ask.serverName}/${ask.tool} have changed since this was asked, so nothing was saved. The assistant can ask again.`,
    )
  }

  const known = new Map(
    (current?.groups ?? []).flatMap((group) =>
      group.values.map((value) => [value.id, value.label] as const),
    ),
  )
  const added = [
    ...new Set(
      ask.proposed.groups.flatMap((group) =>
        group.values.filter((id) => !known.has(id)),
      ),
    ),
  ]
  const run = scriptRunner(scripts)
  const labels = await labelsFor(
    run,
    {
      serverId: ask.serverId,
      calls: ask.proposed.calls,
      canonical: ask.proposed.canonical,
      label: ask.proposed.label,
    },
    added,
  )
  const saved = await saveGrouping(
    ctx,
    ask.serverId,
    ask.tool,
    {
      ...ask.proposed,
      perValue: ask.proposed.perValue === true,
      groups: [
        ...ask.proposed.groups.map((group) => ({
          name: group.name,
          values: group.values.map((id) => ({
            id,
            label: known.get(id) ?? labels.get(id) ?? null,
          })),
        })),
        // The groups the owner's answers made one per value stay, by id,
        // with their levels: a proposal neither shows nor changes them.
        ...(current?.groups ?? [])
          .filter((group) => group.valueGroup)
          .map((group) => ({
            id: group.id,
            name: group.name,
            values: group.values,
          })),
      ],
    },
    { basis: ask.basis },
  )

  // As many as were proposed: never the groups the owner's answers made.
  const count = saved.groups.filter((group) => !group.valueGroup).length

  return `Saved the groups of ${ask.serverName}/${ask.tool}: ${count === 1 ? "1 group" : `${count} groups`}. No level was set: each group follows the tool's level until the owner gives it one on the token's page.`
}

/** What the owner's page sends for one group. */
export type OwnerGroupInput = {
  id?: string
  name: string
  /** Canonical ids the group holds already, and keeps. */
  keep: string[]
  /** Values typed in, each made a canonical id by the `canonical` program. */
  add: string[]
}

/**
 * The owner's save of a tool's groups: a typed value is put through the
 * `canonical` program first, so what is stored is the canonical id, and one
 * it cannot make an id of is refused by name; each new id gets its name from
 * `label`. Throws what is wrong.
 */
export async function saveOwnerGrouping(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  input: Omit<GroupingInput, "groups"> & { groups: OwnerGroupInput[] },
  scripts: ScriptEnv,
): Promise<Grouping> {
  const current = await readGrouping(ctx, serverId, tool)
  const known = new Map(
    (current?.groups ?? []).flatMap((group) =>
      group.values.map((value) => [value.id, value.label] as const),
    ),
  )
  const typed = input.groups.flatMap((group) => group.add)

  if (typed.length > MAX_SCRIPTED_VALUES_PER_SAVE) {
    throw invalid(
      `Add at most ${MAX_SCRIPTED_VALUES_PER_SAVE} values at a time.`,
    )
  }

  // The programs as they are being saved, checked before they are run.
  const checked = await checkGroupingInput(ctx, serverId, tool, {
    ...input,
    groups: input.groups.map((group) => ({
      ...(group.id ? { id: group.id } : {}),
      name: group.name,
      values: group.keep.map((id) => ({ id })),
    })),
  })
  const run = scriptRunner(scripts)
  const grouping = {
    serverId,
    calls: checked.calls,
    canonical: checked.canonical,
    label: checked.label,
  }
  const made = new Map<string, string>()

  for (const value of new Set(typed)) {
    const id = await run(grouping, "canonical", value)

    if (id === null) {
      throw invalid(
        `The canonical program made no id of "${value.slice(0, 80)}". Check the value, or the program.`,
      )
    }

    made.set(value, id)
  }

  const fresh = [...new Set([...made.values()].filter((id) => !known.has(id)))]
  const labels = await labelsFor(run, grouping, fresh)

  return saveGrouping(ctx, serverId, tool, {
    argument: checked.arguments,
    canonical: checked.canonical,
    label: checked.label,
    calls: checked.calls,
    perValue: checked.perValue === true,
    groups: input.groups.map((group, index) => ({
      ...(group.id ? { id: group.id } : {}),
      name: checked.groups[index]!.name,
      values: [
        ...group.keep.map((id) => ({ id, label: known.get(id) ?? null })),
        ...group.add.map((value) => {
          const id = made.get(value)!
          return { id, label: known.get(id) ?? labels.get(id) ?? null }
        }),
      ],
    })),
  })
}
