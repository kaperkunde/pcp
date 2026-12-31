import type { Prisma } from "@/lib/generated/prisma/client"

import { TOOL_ACCESS_LEVELS, type ToolAccess } from "../constants"
import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { db } from "../db"
import { invalid, notFound } from "../errors"
import { newId } from "../ids"
import { levelNameKey } from "../level-names"
import { hiddenCharacter } from "../memories"
import { parsePointer } from "../openapi/patch"
import { openJson, sealJson } from "../sealed"
import { groupDecides, groupIdOf } from "../token-group-rows"
import { checkSyntax } from "../code/quickjs"
import {
  openTool,
  openTools,
  TOOL_ABOUT_SELECT,
  TOOL_SCHEMA_SELECT,
  toolNameWhere,
} from "../tool-rows"

import {
  MAX_GROUP_ARGUMENT_CHARS,
  MAX_GROUP_ARGUMENTS,
  MAX_GROUP_CALLS,
  MAX_GROUP_LABEL_CHARS,
  MAX_GROUP_NAME_CHARS,
  MAX_GROUP_VALUE_CHARS,
  MAX_GROUPS_PER_TOOL,
  MAX_SCRIPT_CHARS,
  MAX_VALUE_GROUPS_PER_GROUPING,
  MAX_VALUES_PER_GROUP,
} from "./limits"

/**
 * A tool's groups (#232): one argument of the tool or several (#246), two
 * programs, and groups of the canonical values those arguments can have (a
 * list's items each one), each group with a level of its own (the owner's,
 * per token or for all tokens). Kept per server instance and tool, sealed,
 * never in a linked repository.
 *
 * What a call's level comes to is decide.ts; this file is the rows: reading
 * and writing a grouping and its groups' levels.
 */

const TABLE = "tool_grouping"

/** One value in a group: its canonical id, and the name shown for it. */
export type GroupValue = { id: string; label: string | null }

export type ToolGroup = {
  id: string
  name: string
  values: GroupValue[]
  /**
   * Made by the owner's answer to a per-value grouping's ask, for one value
   * (writeValueGroup); otherwise an ordinary group, counted apart from the
   * others (MAX_VALUE_GROUPS_PER_GROUPING) and kept when an assistant's
   * proposal is saved.
   */
  valueGroup?: boolean
}

export type Grouping = {
  id: string
  serverId: string
  /** The tool the groups are for. */
  tool: string
  /**
   * JSON Pointers into the call's arguments, one or several (#246): every
   * value at each counts, a list's items one by one (decide.ts).
   */
  arguments: string[]
  /** The program that turns one value into its canonical id. */
  canonical: string
  /** The program that turns a canonical id into a name to show. */
  label: string
  /** The tools of the same server the programs may call (each Read). */
  calls: string[]
  /**
   * One group per value: a call whose value no group decides asks the
   * owner, who may answer for that value alone, which makes a group of it.
   */
  perValue?: boolean
  groups: ToolGroup[]
}

/** A grouping as the owner or an assistant gives it, before it is checked. */
export type GroupingInput = {
  /** One JSON Pointer, or several (#246). */
  argument: string | string[]
  canonical: string
  label: string
  calls: string[]
  /** One group per value (Grouping `perValue`); false when left out. */
  perValue?: boolean
  groups: Array<{
    /** A group it already has, to keep its levels; else matched by name. */
    id?: string
    name: string
    values: Array<{ id: string; label?: string | null }>
  }>
}

type Sealed = {
  tool: string
  /** The first argument, as a grouping from before #246 has its only one. */
  argument: string
  /** The others, only when there are any (#246). */
  more?: string[]
  canonical: string
  label: string
  calls: string[]
  /** Only when true, so a grouping from before reads as it did. */
  perValue?: true
}
type SealedGroup = { name: string; values: GroupValue[]; valueGroup?: true }

function groupingAad(id: string): string {
  return `${TABLE}:${id}`
}

function groupAad(id: string): string {
  return `tool_group:${id}`
}

/** The key a tool's grouping is kept under on its server. */
function toolKey(ctx: VaultContext, serverId: string, tool: string): string {
  return levelNameKey(ctx, serverId, tool)
}

function open(
  ctx: VaultContext,
  row: {
    id: string
    serverId: string
    sealed: Uint8Array
    groups: Array<{ id: string; position: number; sealed: Uint8Array }>
  },
): Grouping {
  const head = openJson<Sealed>(ctx.dek, groupingAad(row.id), row.sealed)!

  return {
    id: row.id,
    serverId: row.serverId,
    tool: head.tool,
    arguments: [head.argument, ...(head.more ?? [])],
    canonical: head.canonical,
    label: head.label,
    calls: head.calls,
    perValue: head.perValue === true,
    groups: [...row.groups]
      .sort((a, b) => a.position - b.position)
      .map((group) => {
        const body = openJson<SealedGroup>(
          ctx.dek,
          groupAad(group.id),
          group.sealed,
        )!

        return {
          id: group.id,
          name: body.name,
          values: body.values,
          ...(body.valueGroup ? { valueGroup: true } : {}),
        }
      }),
  }
}

/** accessKey's shape, without its imports: "<server id>/<tool>". */
export function groupingKey(serverId: string, tool: string): string {
  return `${serverId}/${tool}`
}

/** Every grouping on these servers, by groupingKey. */
export async function loadGroupings(
  ctx: VaultContext,
  serverIds: readonly string[],
  client: Prisma.TransactionClient = db(),
): Promise<Map<string, Grouping>> {
  if (serverIds.length === 0) {
    return new Map()
  }

  const rows = await client.toolGrouping.findMany({
    where: { vaultId: ctx.vaultId, serverId: { in: [...serverIds] } },
    include: { groups: true },
  })

  return new Map(
    rows.map((row) => {
      const grouping = open(ctx, row)
      return [groupingKey(row.serverId, grouping.tool), grouping] as const
    }),
  )
}

/** One tool's grouping, or null. */
export async function readGrouping(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<Grouping | null> {
  const row = await db().toolGrouping.findFirst({
    where: {
      vaultId: ctx.vaultId,
      serverId,
      toolName: toolKey(ctx, serverId, tool),
    },
    include: { groups: true },
  })

  return row ? open(ctx, row) : null
}

/**
 * What a request or a proposal was made against: a keyed hash of the
 * grouping's content (not its ids, its groups' levels, or the groups the
 * owner's answers made one per value, which a proposal keeps), or "none".
 * A change moves it, and what was shown is then written no more.
 */
export function groupingBasis(
  ctx: VaultContext,
  grouping: Grouping | null,
): string {
  if (!grouping) {
    return "none"
  }

  return keyedHash(
    ctx.dek,
    "pcp tool grouping basis",
    JSON.stringify({
      tool: grouping.tool,
      // A grouping by one argument hashes as it did before #246.
      argument: grouping.arguments[0],
      ...(grouping.arguments.length > 1
        ? { more: grouping.arguments.slice(1) }
        : {}),
      canonical: grouping.canonical,
      label: grouping.label,
      calls: grouping.calls,
      ...(grouping.perValue ? { perValue: true } : {}),
      groups: grouping.groups
        .filter((group) => !group.valueGroup)
        .map((group) => ({
          name: group.name,
          values: group.values.map((value) => value.id),
        })),
    }),
  )
}

function shown(text: string, what: string): void {
  const hidden = hiddenCharacter(text)

  if (hidden) {
    throw invalid(
      `${what} has a character that does not show on screen (${hidden}); the owner reads it as it is, so take it out.`,
    )
  }
}

/**
 * A value a group holds, as the owner or an assistant wrote it: text that
 * shows on screen, one line, bounded. What it is compared with is the
 * canonical id a program makes of an argument, so it is exact.
 */
export function checkGroupValue(text: unknown, what = "A value"): string {
  if (typeof text !== "string" || text.trim() === "") {
    throw invalid(`${what} is text, and not empty.`)
  }

  if (text.length > MAX_GROUP_VALUE_CHARS || /[\r\n]/.test(text)) {
    throw invalid(
      `${what} is one line of ${MAX_GROUP_VALUE_CHARS} characters at most.`,
    )
  }

  shown(text, what)

  return text
}

/** A name shown for a value: untrusted text, bounded, one line. */
export function cleanLabel(text: unknown): string | null {
  if (typeof text !== "string") {
    return null
  }

  const one = text
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f​-‏‪-‮⁠-⁤⁦-⁩﻿]+/g, " ")
    .trim()
    .slice(0, MAX_GROUP_LABEL_CHARS)

  return one === "" ? null : one
}

/** One pointer or several, as a list (#246). */
export function pointersOf(argument: string | readonly string[]): string[] {
  return typeof argument === "string" ? [argument] : [...argument]
}

/** A grouping as checked: its arguments a list of distinct pointers. */
export type CheckedGrouping = Omit<GroupingInput, "argument"> & {
  arguments: string[]
}

/**
 * The input checked and cleaned, for the tool of this server: each argument
 * one of its inputSchema's (when it says), text, a number or a list of them
 * (#246); two programs that compile and show on screen, calls that are
 * tools of the same server, groups with names and exact values. Throws what
 * is wrong, for the asker to fix.
 */
export async function checkGroupingInput(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  input: GroupingInput,
): Promise<CheckedGrouping> {
  const server = await db().mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId },
    select: { id: true, kind: true },
  })

  if (!server) {
    throw notFound("That server")
  }

  const row = await db()
    .mcpTool.findFirst({
      where: toolNameWhere(ctx, serverId, tool),
      select: TOOL_SCHEMA_SELECT,
    })
    .then((found) => found && openTool(ctx, found))

  if (!row) {
    throw notFound("That tool")
  }

  const given = Array.isArray(input.argument)
    ? input.argument
    : [input.argument ?? ""]

  if (given.length === 0) {
    throw invalid(
      `Name the argument by a JSON Pointer like "/recipient", or several like "/to", "/cc" and "/bcc".`,
    )
  }

  if (given.length > MAX_GROUP_ARGUMENTS) {
    throw invalid(
      `A grouping is decided by ${MAX_GROUP_ARGUMENTS} arguments at most.`,
    )
  }

  const pointers = [...new Set(given.map(String))]

  for (const argument of pointers) {
    if (
      !argument.startsWith("/") ||
      argument === "/" ||
      argument.length > MAX_GROUP_ARGUMENT_CHARS
    ) {
      throw invalid(
        `An argument is named by a JSON Pointer like "/recipient" or "/owner".`,
      )
    }

    shown(argument, "The argument")
    checkArgumentInSchema(row.inputSchema, parsePointer(argument), tool)
  }

  const programs = {
    canonical: input.canonical,
    label: input.label,
  }

  for (const [name, program] of Object.entries(programs)) {
    if (typeof program !== "string" || program.trim() === "") {
      throw invalid(`The ${name} program is JavaScript, and not empty.`)
    }

    if (program.length > MAX_SCRIPT_CHARS) {
      throw invalid(
        `The ${name} program is ${program.length.toLocaleString("en")} characters; ${MAX_SCRIPT_CHARS.toLocaleString("en")} at most, for the owner to read.`,
      )
    }

    shown(program, `The ${name} program`)

    const problem = await checkSyntax(program)

    if (problem) {
      throw invalid(`The ${name} program does not compile: ${problem}`)
    }
  }

  const calls = [...new Set((input.calls ?? []).map(String))]

  if (calls.length > MAX_GROUP_CALLS) {
    throw invalid(
      `A grouping's programs may call ${MAX_GROUP_CALLS} tools at most.`,
    )
  }

  if (calls.length > 0) {
    if (server.kind === "wrapper") {
      throw invalid(
        "A wrapper's tool lists no calls for its programs: a program never calls a wrapper's tool.",
      )
    }

    const known = new Set(
      openTools(
        ctx,
        await db().mcpTool.findMany({
          where: { serverId },
          select: TOOL_ABOUT_SELECT,
        }),
      ).map((entry) => entry.name),
    )

    for (const call of calls) {
      if (!known.has(call)) {
        throw invalid(
          `The programs may call only tools of this server, and it has no tool "${call.slice(0, 80)}".`,
        )
      }

      shown(call, "A call")
    }
  }

  const groups = input.groups ?? []

  // Which of them were made one per value is known to saveGrouping, which
  // counts each kind against its own bound.
  if (groups.length > MAX_GROUPS_PER_TOOL + MAX_VALUE_GROUPS_PER_GROUPING) {
    throw invalid(`A tool has ${MAX_GROUPS_PER_TOOL} groups at most.`)
  }

  const names = new Set<string>()
  const cleaned = groups.map((group) => {
    const name = typeof group.name === "string" ? group.name.trim() : ""

    if (
      name === "" ||
      name.length > MAX_GROUP_NAME_CHARS ||
      /[\r\n]/.test(name)
    ) {
      throw invalid(
        `A group has a name of ${MAX_GROUP_NAME_CHARS} characters at most, on one line.`,
      )
    }

    shown(name, "A group's name")

    if (names.has(name)) {
      throw invalid(`Two groups are called "${name}".`)
    }

    names.add(name)

    if ((group.values ?? []).length > MAX_VALUES_PER_GROUP) {
      throw invalid(
        `The group "${name}" holds ${MAX_VALUES_PER_GROUP} values at most.`,
      )
    }

    const seen = new Set<string>()
    const values = (group.values ?? []).flatMap((value) => {
      const id = checkGroupValue(value.id, `A value in "${name}"`)

      if (seen.has(id)) {
        return []
      }

      seen.add(id)

      return [{ id, label: cleanLabel(value.label) }]
    })

    return { ...(group.id ? { id: group.id } : {}), name, values }
  })

  return {
    arguments: pointers,
    canonical: input.canonical,
    label: input.label,
    calls,
    perValue: input.perValue === true,
    groups: cleaned,
  }
}

/**
 * The argument as the tool's own schema describes it, where it says: the
 * first step has to be one of its properties when it takes no others.
 */
function checkArgumentInSchema(
  schemaText: string | undefined,
  tokens: string[],
  tool: string,
): void {
  let schema: unknown

  try {
    schema = JSON.parse(schemaText ?? "")
  } catch {
    return
  }

  if (schema === null || typeof schema !== "object") {
    return
  }

  const { properties, additionalProperties } = schema as {
    properties?: Record<string, unknown>
    additionalProperties?: unknown
  }

  if (
    properties &&
    typeof properties === "object" &&
    additionalProperties === false &&
    !Object.hasOwn(properties, tokens[0]!)
  ) {
    throw invalid(
      `${tool} has no argument "${tokens[0]}". Its arguments: ${Object.keys(properties).slice(0, 30).join(", ")}.`,
    )
  }

  const where = tokens.map((each) => `/${each}`).join("")
  const notExact = () =>
    invalid(
      `${tool}'s argument ${where} is not text, a number or a list of them, so its values cannot be grouped exactly.`,
    )

  // Exact values only: on the way, objects only (a pointer into a list
  // would decide by one item alone, and let the others through unasked).
  let node: unknown = schema

  for (const token of tokens) {
    const kinds = typesOf(node)

    if (kinds.length > 0 && kinds.some((kind) => kind !== "object")) {
      throw notExact()
    }

    const next = (node as { properties?: Record<string, unknown> } | null)
      ?.properties
    node = next && Object.hasOwn(next, token) ? next[token] : undefined

    if (node === undefined) {
      return
    }
  }

  if (!exactValues(node)) {
    throw notExact()
  }
}

/** The types a schema's own `type` names; none when it names none. */
function typesOf(node: unknown): string[] {
  const type = (node as { type?: unknown } | null)?.type

  return Array.isArray(type)
    ? type.map(String)
    : type === undefined
      ? []
      : [String(type)]
}

/**
 * Whether a schema allows only exact values: text or a number, or a list
 * of them (#246), whose every item counts; where it says, through each of
 * its `anyOf` and `oneOf` choices too. A schema that does not say passes,
 * and what a call sends is read the same way (decide.ts readValues).
 */
function exactValues(node: unknown, items = false): boolean {
  if (node === null || typeof node !== "object") {
    return true
  }

  const scalar = ["string", "number", "integer", ...(items ? [] : ["null"])]
  const { anyOf, oneOf, prefixItems } = node as {
    anyOf?: unknown
    oneOf?: unknown
    prefixItems?: unknown
  }
  const own = typesOf(node).every((kind) => {
    if (scalar.includes(kind)) {
      return true
    }

    const listed = (node as { items?: unknown }).items

    return (
      kind === "array" &&
      !items &&
      prefixItems === undefined &&
      !Array.isArray(listed) &&
      exactValues(listed, true)
    )
  })

  return (
    own &&
    [anyOf, oneOf].every(
      (choices) =>
        !Array.isArray(choices) ||
        choices.every((choice) => exactValues(choice, items)),
    )
  )
}

/** The grouping's head as it is sealed: `perValue` only when true. */
function sealedHead(
  tool: string,
  head: Pick<Grouping, "arguments" | "canonical" | "label" | "calls"> & {
    perValue?: boolean
  },
): Sealed {
  return {
    tool,
    argument: head.arguments[0]!,
    ...(head.arguments.length > 1 ? { more: head.arguments.slice(1) } : {}),
    canonical: head.canonical,
    label: head.label,
    calls: head.calls,
    ...(head.perValue ? { perValue: true as const } : {}),
  }
}

/**
 * Writes a tool's grouping whole: what the input says, to the grouping as it
 * is (a group it names by id, or by the name it has, keeps its levels and
 * whether an answer made it for one value; one it no longer names goes with
 * its levels). `basis`, when given, is what the grouping was when the owner
 * was shown the change: moved since, nothing is written. Returns the
 * grouping as written.
 */
export async function saveGrouping(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  input: GroupingInput,
  { basis }: { basis?: string } = {},
): Promise<Grouping> {
  const checked = await checkGroupingInput(ctx, serverId, tool, input)
  const key = toolKey(ctx, serverId, tool)

  return db().$transaction(async (tx) => {
    const existing = await tx.toolGrouping.findFirst({
      where: { vaultId: ctx.vaultId, serverId, toolName: key },
      include: { groups: true },
    })

    if (
      basis !== undefined &&
      groupingBasis(ctx, existing ? open(ctx, existing) : null) !== basis
    ) {
      throw invalid(
        "The tool's groups changed since they were shown, so nothing was written.",
      )
    }

    const id = existing?.id ?? newId()
    const sealed = sealJson(ctx.dek, groupingAad(id), sealedHead(tool, checked))

    if (existing) {
      await tx.toolGrouping.update({ where: { id }, data: { sealed } })
    } else {
      await tx.toolGrouping.create({
        data: { id, vaultId: ctx.vaultId, serverId, toolName: key, sealed },
      })
    }

    const had = new Map(
      (existing?.groups ?? []).map((group) => [
        group.id,
        openJson<SealedGroup>(ctx.dek, groupAad(group.id), group.sealed)!,
      ]),
    )
    const kept = new Set<string>()
    let ordinary = 0
    let byValue = 0

    for (const [position, group] of checked.groups.entries()) {
      const byId = group.id && had.has(group.id) && !kept.has(group.id)
      const byName = byId
        ? null
        : [...had].find(
            ([hadId, body]) => body.name === group.name && !kept.has(hadId),
          )?.[0]
      const groupId = byId ? group.id! : (byName ?? newId())
      const valueGroup = had.get(groupId)?.valueGroup === true

      if (valueGroup) {
        byValue += 1
      } else {
        ordinary += 1
      }

      const body = sealJson(ctx.dek, groupAad(groupId), {
        name: group.name,
        values: group.values.map((value) => ({
          id: value.id,
          label: value.label ?? null,
        })),
        ...(valueGroup ? { valueGroup: true as const } : {}),
      } satisfies SealedGroup)

      if (had.has(groupId)) {
        kept.add(groupId)
        await tx.toolGroup.update({
          where: { id: groupId },
          data: { position, sealed: body },
        })
      } else {
        await tx.toolGroup.create({
          data: { id: groupId, groupingId: id, position, sealed: body },
        })
      }
    }

    if (ordinary > MAX_GROUPS_PER_TOOL) {
      throw invalid(`A tool has ${MAX_GROUPS_PER_TOOL} groups at most.`)
    }

    if (byValue > MAX_VALUE_GROUPS_PER_GROUPING) {
      throw invalid(
        `A tool keeps ${MAX_VALUE_GROUPS_PER_GROUPING} groups made one per value at most.`,
      )
    }

    const gone = [...had.keys()].filter((groupId) => !kept.has(groupId))

    if (gone.length > 0) {
      await tx.toolGroup.deleteMany({ where: { id: { in: gone } } })
    }

    const row = await tx.toolGrouping.findUniqueOrThrow({
      where: { id },
      include: { groups: true },
    })

    return open(ctx, row)
  })
}

/** Takes a tool's grouping away, with its groups and their levels. */
export async function removeGrouping(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<void> {
  await db().toolGrouping.deleteMany({
    where: {
      vaultId: ctx.vaultId,
      serverId,
      toolName: toolKey(ctx, serverId, tool),
    },
  })
}

// ---- Levels -----------------------------------------------------------------

/**
 * A group's levels for one token: its own, those of the group of tokens it
 * is in (token-groups.ts), and the ones for all tokens.
 */
export type GroupLevels = {
  own: Map<string, ToolAccess>
  group: Map<string, ToolAccess>
  shared: Map<string, ToolAccess>
}

function isLevel(value: string): value is ToolAccess {
  return (TOOL_ACCESS_LEVELS as readonly string[]).includes(value)
}

/** Every group level for one token, as GroupLevels holds them. */
export async function loadGroupLevels(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<GroupLevels> {
  const inGroup = await groupIdOf(tokenId, client)
  const [own, group, shared] = await Promise.all([
    client.apiTokenToolGroupAccess.findMany({
      where: { tokenId },
      select: { groupId: true, access: true },
    }),
    inGroup
      ? client.apiTokenToolGroupAccess.findMany({
          where: { tokenId: inGroup },
          select: { groupId: true, access: true },
        })
      : [],
    client.vaultToolGroupAccess.findMany({
      where: { vaultId: ctx.vaultId },
      select: { groupId: true, access: true },
    }),
  ])
  const map = (rows: Array<{ groupId: string; access: string }>) =>
    new Map(
      rows.flatMap((row) =>
        isLevel(row.access) ? [[row.groupId, row.access] as const] : [],
      ),
    )

  return { own: map(own), group: map(group), shared: map(shared) }
}

/**
 * What applies to a group: the token's own level, else that of the group of
 * tokens it is in, else all tokens', else none.
 */
export function effectiveGroupLevel(
  levels: GroupLevels,
  groupId: string,
): ToolAccess | null {
  return (
    levels.own.get(groupId) ??
    levels.group.get(groupId) ??
    levels.shared.get(groupId) ??
    null
  )
}

async function requireGroup(ctx: VaultContext, groupId: string): Promise<void> {
  const found = await db().toolGroup.findFirst({
    where: { id: groupId, grouping: { vaultId: ctx.vaultId } },
    select: { id: true },
  })

  if (!found) {
    throw notFound("That group")
  }
}

/**
 * One of the token's own levels for a group; null takes it away, so the
 * group follows the level for all tokens, or the tool's own.
 */
export async function writeGroupLevel(
  ctx: VaultContext,
  tokenId: string,
  groupId: string,
  access: ToolAccess | null,
): Promise<void> {
  await requireGroup(ctx, groupId)

  if (access === null) {
    await db().apiTokenToolGroupAccess.deleteMany({
      where: { tokenId, groupId },
    })
    return
  }

  await db().apiTokenToolGroupAccess.upsert({
    where: { tokenId_groupId: { tokenId, groupId } },
    create: { tokenId, groupId, access },
    update: { access },
  })
}

/**
 * The "All tokens" box on a group's row, as a tool's: ticked, the level that
 * applies to this token becomes the group's level for every token and the
 * token's own goes; unticked, the level for all tokens goes and this token
 * keeps what it had as its own.
 */
export async function setGroupLevelShared(
  ctx: VaultContext,
  tokenId: string,
  groupId: string,
  shared: boolean,
): Promise<void> {
  await requireGroup(ctx, groupId)
  const levels = await loadGroupLevels(ctx, tokenId)

  if (levels.group.has(groupId)) {
    throw groupDecides()
  }

  const level = effectiveGroupLevel(levels, groupId)

  if (shared) {
    if (level === null) {
      return
    }

    await db().$transaction([
      db().vaultToolGroupAccess.upsert({
        where: { groupId },
        create: { groupId, vaultId: ctx.vaultId, access: level },
        update: { access: level },
      }),
      db().apiTokenToolGroupAccess.deleteMany({ where: { tokenId, groupId } }),
    ])
    return
  }

  await db().$transaction([
    db().vaultToolGroupAccess.deleteMany({ where: { groupId } }),
    ...(level !== null
      ? [
          db().apiTokenToolGroupAccess.upsert({
            where: { tokenId_groupId: { tokenId, groupId } },
            create: { tokenId, groupId, access: level },
            update: { access: level },
          }),
        ]
      : []),
  ])
}

/** The group that holds this one value and nothing else, if any. */
export function groupOfValue(
  grouping: Grouping,
  id: string,
): ToolGroup | undefined {
  return grouping.groups.find(
    (group) => group.values.length === 1 && group.values[0]!.id === id,
  )
}

/** The groups the owner's answers made one per value. */
export function valueGroupCount(grouping: Grouping): number {
  return grouping.groups.filter((group) => group.valueGroup).length
}

/**
 * Whether an ask about values of a per-value grouping (one, or several
 * #246) may be answered for those values alone: the grouping is still the
 * one asked about and still per value, and for each value a group holds
 * just that value or one more may be made, for all of them together.
 * `full` when only the bound is in the way.
 */
export function valueAnswer(
  grouping: Grouping | null,
  groupingId: string,
  canonicals: readonly string[],
): { offer: boolean; full: boolean } {
  if (
    !grouping ||
    grouping.id !== groupingId ||
    !grouping.perValue ||
    canonicals.length === 0
  ) {
    return { offer: false, full: false }
  }

  const fresh = new Set(
    canonicals.filter((canonical) => !groupOfValue(grouping, canonical)),
  ).size
  const full =
    fresh > 0 &&
    valueGroupCount(grouping) + fresh > MAX_VALUE_GROUPS_PER_GROUPING

  return { offer: !full, full }
}

/** A group name made of a value's label, unique among the grouping's. */
function valueGroupName(
  label: string | null,
  canonical: string,
  taken: Set<string>,
): string {
  const shows = (text: string | null): text is string =>
    text !== null && text.trim() !== "" && hiddenCharacter(text) === null
  const base = (shows(label) ? label : canonical)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_GROUP_NAME_CHARS)

  if (!taken.has(base)) {
    return base
  }

  for (let n = 2; ; n += 1) {
    const suffix = ` (${n})`
    const name = `${base.slice(0, MAX_GROUP_NAME_CHARS - suffix.length)}${suffix}`

    if (!taken.has(name)) {
      return name
    }
  }
}

/**
 * The owner's answer for values of a per-value grouping (#232; several, as
 * a mail's recipients, #246): the token's own level on the group that holds
 * just each value, made for it when none does (named by its label, holding
 * exactly that canonical id, marked as made one per value), never the
 * tool's level or another group's. Every value or none, in one transaction:
 * refused, writing nothing, when the grouping changed since the ask
 * (another id, or no longer per value) or the new groups would pass
 * MAX_VALUE_GROUPS_PER_GROUPING. Returns the groups' ids.
 */
export async function writeValueGroup(
  ctx: VaultContext,
  tokenId: string,
  ask: {
    serverId: string
    tool: string
    groupingId: string
    values: ReadonlyArray<{ canonical: string; label: string | null }>
  },
  access: ToolAccess,
): Promise<string[]> {
  const values = ask.values.map((value) => ({
    canonical: checkGroupValue(value.canonical),
    label: cleanLabel(value.label),
  }))

  return db().$transaction(async (tx) => {
    const row = await tx.toolGrouping.findFirst({
      where: {
        vaultId: ctx.vaultId,
        serverId: ask.serverId,
        toolName: toolKey(ctx, ask.serverId, ask.tool),
      },
      include: { groups: true },
    })
    const grouping = row ? open(ctx, row) : null
    const answer = valueAnswer(
      grouping,
      ask.groupingId,
      values.map((value) => value.canonical),
    )

    if (!answer.offer || !grouping) {
      throw invalid(
        answer.full
          ? `This tool already keeps ${MAX_VALUE_GROUPS_PER_GROUPING} groups made one per value, or would with these, so no group was made. Remove some on the server's page, or answer for the tool.`
          : "The tool's groups changed since this was asked, so no group was made.",
      )
    }

    const names = new Set(grouping.groups.map((group) => group.name))
    let position = Math.max(-1, ...(row?.groups ?? []).map((g) => g.position))
    const ids: string[] = []

    for (const { canonical, label } of values) {
      let groupId =
        groupOfValue(grouping, canonical)?.id ??
        ids.find((_, index) => values[index]!.canonical === canonical)

      if (!groupId) {
        groupId = newId()
        const name = valueGroupName(label, canonical, names)
        names.add(name)
        position += 1
        await tx.toolGroup.create({
          data: {
            id: groupId,
            groupingId: grouping.id,
            position,
            sealed: sealJson(ctx.dek, groupAad(groupId), {
              name,
              values: [{ id: canonical, label }],
              valueGroup: true,
            } satisfies SealedGroup),
          },
        })
      }

      ids.push(groupId)
      await tx.apiTokenToolGroupAccess.upsert({
        where: { tokenId_groupId: { tokenId, groupId } },
        create: { tokenId, groupId, access },
        update: { access },
      })
    }

    return ids
  })
}

/** The groups that hold one canonical id, among a grouping's. */
export function groupsHolding(grouping: Grouping, id: string): ToolGroup[] {
  return grouping.groups.filter((group) =>
    group.values.some((value) => value.id === id),
  )
}

/**
 * A server's groupings, their groups and every level of those groups (each
 * token's own, and for all tokens) onto another server, as made on a
 * definition's other instance (definitions.ts): new ids, everything sealed
 * again for its new row. The tools are the same, so nothing else changes.
 */
export async function copyGroupings(
  ctx: VaultContext,
  fromId: string,
  toId: string,
): Promise<void> {
  const rows = await db().toolGrouping.findMany({
    where: { vaultId: ctx.vaultId, serverId: fromId },
    include: {
      groups: {
        include: { tokenAccess: true, sharedAccess: true },
      },
    },
  })

  if (rows.length === 0) {
    return
  }

  await db().$transaction(async (tx) => {
    for (const row of rows) {
      const grouping = open(ctx, row)
      const id = newId()

      await tx.toolGrouping.create({
        data: {
          id,
          vaultId: ctx.vaultId,
          serverId: toId,
          toolName: toolKey(ctx, toId, grouping.tool),
          sealed: sealJson(
            ctx.dek,
            groupingAad(id),
            sealedHead(grouping.tool, grouping),
          ),
        },
      })

      for (const group of row.groups) {
        const body = openJson<SealedGroup>(
          ctx.dek,
          groupAad(group.id),
          group.sealed,
        )!
        const groupId = newId()

        await tx.toolGroup.create({
          data: {
            id: groupId,
            groupingId: id,
            position: group.position,
            sealed: sealJson(ctx.dek, groupAad(groupId), body),
          },
        })

        if (group.tokenAccess.length > 0) {
          await tx.apiTokenToolGroupAccess.createMany({
            data: group.tokenAccess.map((level) => ({
              tokenId: level.tokenId,
              groupId,
              access: level.access,
            })),
          })
        }

        for (const level of group.sharedAccess) {
          await tx.vaultToolGroupAccess.create({
            data: { groupId, vaultId: level.vaultId, access: level.access },
          })
        }
      }
    }
  })
}

/** A tool's grouping under the tool's new name; one there already stays. */
export async function renameGrouping(
  ctx: VaultContext,
  serverId: string,
  from: string,
  to: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const under = (tool: string) => ({
    serverId_toolName: { serverId, toolName: toolKey(ctx, serverId, tool) },
  })
  const row = await tx.toolGrouping.findUnique({ where: under(from) })

  if (!row) {
    return
  }

  if (await tx.toolGrouping.findUnique({ where: under(to) })) {
    await tx.toolGrouping.delete({ where: { id: row.id } })
    return
  }

  const head = openJson<Sealed>(ctx.dek, groupingAad(row.id), row.sealed)!
  await tx.toolGrouping.update({
    where: { id: row.id },
    data: {
      toolName: toolKey(ctx, serverId, to),
      sealed: sealJson(ctx.dek, groupingAad(row.id), {
        ...head,
        tool: to,
      } satisfies Sealed),
    },
  })
}
