import { offKind } from "../off-servers"
import { requireFeature } from "../edition"
import type { Prisma } from "@/lib/generated/prisma/client"

import { requireLiveToken } from "../api-tokens"
import { TOOL_ACCESS_LEVELS, type ToolAccess } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, notFound, PcpError } from "../errors"
import { keyedHash } from "../crypto"
import { newId } from "../ids"
import { groupDecides, groupIdOf } from "../token-group-rows"
import {
  groupSelect,
  openRow,
  sealFields,
  type SealedGroup,
} from "../sealed-fields"
import { openServer, SERVER_META_SELECT, serverName } from "../server-meta"
import { closeSshConnections } from "../ssh/client"
import { forgetExitAnswers } from "./dial"
import { MAX_EXITS } from "./limits"
import { parseExitLabel, parseExitName } from "./names"

export { parseExitLabel, parseExitName }

/**
 * Exits as the vault keeps them (the `exit` table), and their levels.
 *
 * Only the owner adds, renames or removes an exit, on its SSH server's page.
 * An assistant names one in web_fetch's or the browser's `exit` argument;
 * whether it may use it is a level per token, kept as a web_fetch_rule of
 * kind "exit" keyed by the exit's id, the token's own or for all tokens,
 * the token's own winning: the same lines that decide which sites web fetch
 * and the browser reach, since an exit is only ever a way for those two to
 * go. Without a line an exit is blocked: an assistant cannot ask for one it
 * was never given, only for one the owner set to Ask you first.
 */

/**
 * An exit's name and label, sealed (#96) as one JSON under the vault's key
 * as "exit:<id>:about"; the name is found by its keyed hash (`nameKey`,
 * unique in the vault). A row from before holds them in its plain columns
 * and no hash, until it is converted (lib/core/sealing/convert.ts).
 */
export type ExitAbout = { name: string; label: string }

export const EXIT_ABOUT: SealedGroup<ExitAbout, "about"> = {
  column: "about",
  idKey: "id",
  aad: (id) => `exit:${id}:about`,
  blank: { name: "", label: "" },
}

export const EXIT_ABOUT_SELECT = groupSelect(EXIT_ABOUT)

export function exitNameKey(ctx: VaultContext, name: string): string {
  return keyedHash(ctx.dek, "pcp exit name", name)
}

/** The vault's exit with this name: by its hash, or a row from before by the name. */
export function exitNameWhere(
  ctx: VaultContext,
  name: string,
): Prisma.ExitWhereInput {
  return {
    vaultId: ctx.vaultId,
    OR: [
      { nameKey: exitNameKey(ctx, name) },
      { nameKey: null, plainName: name },
    ],
  }
}

/** What an exit row stores for its name and label. */
export function sealedExit(ctx: VaultContext, id: string, about: ExitAbout) {
  return {
    nameKey: exitNameKey(ctx, about.name),
    ...(sealFields(ctx.dek, EXIT_ABOUT, id, about) as {
      about: Uint8Array<ArrayBuffer>
      plainName: string
      plainLabel: string
    }),
  }
}

/** The exit's name and label, from a row that selected EXIT_ABOUT_SELECT. */
export function openExit<T extends { id: string; about: Uint8Array | null }>(
  ctx: VaultContext,
  row: T,
) {
  return openRow(ctx.dek, EXIT_ABOUT, row)
}

/** The scope of a line for all tokens (web-fetch.ts ALL_TOKENS). */
const ALL = "all"
const KIND = "exit"

export type ExitKind = "ssh" | "service"

export type ExitView = {
  id: string
  name: string
  label: string
  kind: ExitKind
  serverId: string
  serverName: string
  serviceId: string | null
  /**
   * A VPN service's exit: the service, and its state as last read (on its
   * page, a check, a failing call; nothing polls).
   */
  service: { name: string; status: string; statusMessage: string } | null
}

const INCLUDE = {
  server: { select: SERVER_META_SELECT },
  service: { select: { ...SERVER_META_SELECT, status: true } },
} as const

type ExitRow = Prisma.ExitGetPayload<{ include: typeof INCLUDE }>

function view(ctx: VaultContext, row: ExitRow): ExitView {
  const service = row.service ? openServer(ctx, row.service) : null
  const about = openExit(ctx, row)

  return {
    id: row.id,
    name: about.name,
    label: about.label,
    kind: row.kind === "service" ? "service" : "ssh",
    serverId: row.serverId,
    serverName: serverName(ctx, row.server),
    serviceId: row.serviceId,
    service: service
      ? {
          name: service.name,
          status: service.status,
          statusMessage: service.statusMessage,
        }
      : null,
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  )
}

export async function listExits(
  ctx: VaultContext,
  { serverId }: { serverId?: string } = {},
  client: Prisma.TransactionClient = db(),
): Promise<ExitView[]> {
  const rows = await client.exit.findMany({
    where: { vaultId: ctx.vaultId, ...(serverId ? { serverId } : {}) },
    include: INCLUDE,
  })

  return rows
    .filter((row) => !offKind(row.kind))
    .map((row) => view(ctx, row))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** The exit an assistant named, or null. */
export async function findExitByName(
  ctx: VaultContext,
  name: string,
): Promise<ExitView | null> {
  const row = await db().exit.findFirst({
    where: exitNameWhere(ctx, name.trim().toLowerCase()),
    include: INCLUDE,
  })

  return row && !offKind(row.kind) ? view(ctx, row) : null
}

export async function getExit(
  ctx: VaultContext,
  id: string,
): Promise<ExitView> {
  const row = await db().exit.findFirst({
    where: { id, vaultId: ctx.vaultId },
    include: INCLUDE,
  })

  if (!row) {
    throw notFound("That exit")
  }

  return view(ctx, row)
}

/**
 * A new exit's name and label, checked before anything is made: free in
 * the vault, and the vault under its limit. A VPN service's launch checks
 * them before it connects to anything.
 */
export async function checkNewExit(
  ctx: VaultContext,
  input: { name: string; label?: string },
): Promise<{ name: string; label: string }> {
  const name = parseExitName(input.name)
  const label = parseExitLabel(input.label)

  if (
    (await db().exit.count({ where: { vaultId: ctx.vaultId } })) >= MAX_EXITS
  ) {
    throw invalid(`PCP keeps at most ${MAX_EXITS} exits.`)
  }

  if (await db().exit.findFirst({ where: exitNameWhere(ctx, name) })) {
    throw new PcpError("conflict", `There is an exit called ${name} already.`)
  }

  return { name, label }
}

/**
 * The exit of a VPN service PCP just started (services/services.ts
 * register): it leaves through the container's proxy on the SSH server's
 * loopback. Made in the launch, by the owner, never on its own.
 */
export async function createServiceExit(
  ctx: VaultContext,
  input: { serverId: string; serviceId: string; name: string; label?: string },
): Promise<{ id: string }> {
  const { name, label } = await checkNewExit(ctx, input)
  const service = await db().mcpServer.findFirst({
    where: { id: input.serviceId, vaultId: ctx.vaultId, kind: "service" },
    select: { serviceSpec: { select: { hostId: true } } },
  })

  if (!service || service.serviceSpec?.hostId !== input.serverId) {
    throw notFound("That service")
  }

  const id = newId()

  try {
    await db().exit.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        ...sealedExit(ctx, id, { name, label }),
        kind: "service",
        serverId: input.serverId,
        serviceId: input.serviceId,
      },
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PcpError("conflict", `There is an exit called ${name} already.`)
    }

    throw error
  }

  return { id }
}

/** The owner adds an exit that leaves from one of their SSH servers. */
export async function createSshExit(
  ctx: VaultContext,
  input: { serverId: string; name: string; label?: string },
): Promise<{ id: string }> {
  requireFeature("ssh")

  const name = parseExitName(input.name)
  const label = parseExitLabel(input.label)
  const server = await db().mcpServer.findFirst({
    where: { id: input.serverId, vaultId: ctx.vaultId },
    select: { kind: true },
  })

  if (!server) {
    throw notFound("That SSH server")
  }

  if (server.kind !== "ssh") {
    throw invalid("An exit leaves from one of your SSH servers.")
  }

  if (
    (await db().exit.count({ where: { vaultId: ctx.vaultId } })) >= MAX_EXITS
  ) {
    throw invalid(`PCP keeps at most ${MAX_EXITS} exits.`)
  }

  const id = newId()

  try {
    await db().exit.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        ...sealedExit(ctx, id, { name, label }),
        kind: "ssh",
        serverId: input.serverId,
      },
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PcpError("conflict", `There is an exit called ${name} already.`)
    }

    throw error
  }

  return { id }
}

export async function updateExit(
  ctx: VaultContext,
  id: string,
  input: { name: string; label?: string },
): Promise<void> {
  requireFeature("ssh")

  await getExit(ctx, id)
  const name = parseExitName(input.name)
  const label = parseExitLabel(input.label)

  try {
    await db().exit.update({
      where: { id },
      data: sealedExit(ctx, id, { name, label }),
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PcpError("conflict", `There is an exit called ${name} already.`)
    }

    throw error
  }
}

/** Removes an exit and every level set for it. */
export async function deleteExit(ctx: VaultContext, id: string): Promise<void> {
  const exit = await getExit(ctx, id)

  await db().$transaction([
    db().webFetchRule.deleteMany({
      where: { vaultId: ctx.vaultId, kind: KIND, key: id },
    }),
    db().exit.delete({ where: { id } }),
  ])
  forgetExitAnswers(id)

  // What is open through it ends with it. The server's other exits share
  // the connection: the next call that needs one opens it again.
  closeSshConnections(exit.serverId)
}

/**
 * Refuses an exit that was removed or turned off (its SSH server or its VPN
 * service). Asked before every connection, not only when a call opens the
 * exit: a browser tab keeps its dialer between calls, and the SSH
 * connection it uses may be opened again for something else.
 */
export async function assertExitOn(id: string, name: string): Promise<void> {
  const row = await db().exit.findUnique({
    where: { id },
    select: {
      server: { select: { enabled: true } },
      service: { select: { enabled: true } },
    },
  })

  if (!row || !row.server.enabled || row.service?.enabled === false) {
    throw new PcpError("state", `The exit ${name} is closed.`)
  }
}

// ---- Levels -------------------------------------------------------------------

function asAccess(value: string | null | undefined): ToolAccess | null {
  return value && (TOOL_ACCESS_LEVELS as readonly string[]).includes(value)
    ? (value as ToolAccess)
    : null
}

export type ExitDecision = {
  access: ToolAccess
  /** Which line decided: the token's own, its group's, all tokens', or none. */
  by: "own" | "group" | "all" | "none"
}

/** Whether a token may use an exit: its own line, its group's, all tokens', or blocked. */
export async function decideExit(
  vaultId: string,
  tokenId: string,
  exitId: string,
): Promise<ExitDecision> {
  const groupId = await groupIdOf(tokenId)
  const rows = await db().webFetchRule.findMany({
    where: {
      vaultId,
      kind: KIND,
      key: exitId,
      scope: { in: [tokenId, ALL, ...(groupId ? [groupId] : [])] },
    },
  })
  const own = asAccess(rows.find((row) => row.scope === tokenId)?.access)
  const all = asAccess(rows.find((row) => row.scope === ALL)?.access)

  const group = asAccess(rows.find((row) => row.scope === groupId)?.access)

  if (own) return { access: own, by: "own" }
  if (group) return { access: group, by: "group" }
  if (all) return { access: all, by: "all" }
  return { access: "blocked", by: "none" }
}

export type ExitLevelView = ExitView & {
  /** What applies to the token: its own line, its group's, all tokens', or blocked. */
  access: ToolAccess
  own: ToolAccess | null
  inGroup: ToolAccess | null
  shared: ToolAccess | null
}

/** Every exit, with the token's level for it, for the token's page. */
export async function listExitLevels(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<ExitLevelView[]> {
  const groupId = await groupIdOf(tokenId, client)
  const [exits, rows] = await Promise.all([
    listExits(ctx, {}, client),
    client.webFetchRule.findMany({
      where: {
        vaultId: ctx.vaultId,
        kind: KIND,
        scope: { in: [tokenId, ALL, ...(groupId ? [groupId] : [])] },
      },
    }),
  ])

  return exits.map((exit) => {
    const own = asAccess(
      rows.find((row) => row.key === exit.id && row.scope === tokenId)?.access,
    )
    const shared = asAccess(
      rows.find((row) => row.key === exit.id && row.scope === ALL)?.access,
    )

    const inGroup = asAccess(
      rows.find((row) => row.key === exit.id && row.scope === groupId)?.access,
    )

    return {
      ...exit,
      access: own ?? inGroup ?? shared ?? "blocked",
      own,
      inGroup,
      shared,
    }
  })
}

function where(vaultId: string, scope: string, key: string) {
  return { vaultId_scope_kind_key: { vaultId, scope, kind: KIND, key } }
}

/**
 * Writes a line for an exit: the token's own (`tokenId`) or for all tokens
 * (null). The owner's alone, from the token's page or their answer to a
 * request; nothing an assistant sends calls it.
 */
export async function writeExitAccess(
  vaultId: string,
  tokenId: string | null,
  exitId: string,
  access: ToolAccess,
): Promise<void> {
  const scope = tokenId ?? ALL

  await db().webFetchRule.upsert({
    where: where(vaultId, scope, exitId),
    create: {
      id: newId(),
      vaultId,
      tokenId,
      scope,
      kind: KIND,
      key: exitId,
      access,
      addedBy: "owner",
    },
    update: { access },
  })
}

/** Takes away the token's own line for an exit: it follows its group's. */
export async function clearExitLevel(
  ctx: VaultContext,
  tokenId: string,
  exitId: string,
): Promise<void> {
  await db().webFetchRule.deleteMany({
    where: { vaultId: ctx.vaultId, scope: tokenId, kind: KIND, key: exitId },
  })
}

/** The token's own level for an exit, set on its page. */
export async function setExitLevel(
  ctx: VaultContext,
  tokenId: string,
  exitId: string,
  rawAccess: string,
): Promise<void> {
  requireFeature("ssh")

  const { groupId } = await requireLiveToken(ctx, tokenId)
  await getExit(ctx, exitId)
  const access = asAccess(rawAccess)

  if (!access) {
    throw invalid("Choose Allowed, Ask you first or Blocked.")
  }

  const shared = await db().webFetchRule.findUnique({
    where: where(ctx.vaultId, ALL, exitId),
  })

  // Blocked needs a line only to override one for all tokens, or in a group.
  if (access === "blocked" && groupId === null && !asAccess(shared?.access)) {
    await db().webFetchRule.deleteMany({
      where: { vaultId: ctx.vaultId, scope: tokenId, kind: KIND, key: exitId },
    })
    return
  }

  await writeExitAccess(ctx.vaultId, tokenId, exitId, access)
}

/**
 * The "All tokens" box on an exit's line: ticked, the level that applies
 * to this token becomes the one for every token and its own line goes;
 * unticked, the line for all tokens goes and this token keeps the level as
 * its own.
 */
export async function setExitLevelShared(
  ctx: VaultContext,
  tokenId: string,
  exitId: string,
  shared: boolean,
): Promise<void> {
  requireFeature("ssh")

  await requireLiveToken(ctx, tokenId)
  await getExit(ctx, exitId)
  const groupId = await groupIdOf(tokenId)

  if (
    groupId &&
    (await db().webFetchRule.count({
      where: { ...where(ctx.vaultId, groupId, exitId).vaultId_scope_kind_key },
    })) > 0
  ) {
    throw groupDecides()
  }

  const { access } = await decideExit(ctx.vaultId, tokenId, exitId)
  const own = { vaultId: ctx.vaultId, scope: tokenId, kind: KIND, key: exitId }
  const all = { vaultId: ctx.vaultId, scope: ALL, kind: KIND, key: exitId }

  if (shared) {
    await db().$transaction([
      db().webFetchRule.upsert({
        where: where(ctx.vaultId, ALL, exitId),
        create: {
          id: newId(),
          ...all,
          tokenId: null,
          access,
          addedBy: "owner",
        },
        update: { access },
      }),
      db().webFetchRule.deleteMany({ where: own }),
    ])
    return
  }

  if (access === "blocked") {
    await db().$transaction([
      db().webFetchRule.deleteMany({ where: all }),
      db().webFetchRule.deleteMany({ where: own }),
    ])
    return
  }

  await db().$transaction([
    db().webFetchRule.deleteMany({ where: all }),
    db().webFetchRule.upsert({
      where: where(ctx.vaultId, tokenId, exitId),
      create: { id: newId(), ...own, tokenId, access, addedBy: "owner" },
      update: { access },
    }),
  ])
}
