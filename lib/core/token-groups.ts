import type { Prisma } from "@/lib/generated/prisma/client"

import { blankGrant, requireLiveToken } from "./api-tokens"
import {
  listScriptSites,
  removeScriptSite,
  writeScriptAccess,
  writeScriptReach,
} from "./browser-scripts"
import type { VaultContext } from "./context"
import { newHkdfParams } from "./crypto"
import { db } from "./db"
import { invalid, notFound, PcpError } from "./errors"
import { clearExitLevel, listExitLevels, setExitLevel } from "./exits/exits"
import { newId } from "./ids"
import { SERVER_META_SELECT, serverName } from "./server-meta"
import {
  addFolderLevelsOf,
  listFolderLevels,
  writeFolderLevel,
} from "./storage/folder-levels"
import {
  applyGroup,
  GROUP_SWITCHES,
  readGroupOwn,
  settleReach,
  switchesOf,
  writeGroupOwn,
  type GroupSwitch,
} from "./token-group-rows"
import { sealedTokenName, TOKEN_NAME_SELECT, tokenName } from "./token-names"
import {
  accessKey,
  addLevelsOf,
  clearAllowances,
  clearLevels,
  clearToolAccess,
  LEVELS_TRANSACTION,
  loadToolAccess,
  writeToolAccess,
} from "./tool-access"
import { loadGroupLevels, writeGroupLevel } from "./tool-groups/rows"
import {
  clearFetchRule,
  listFetchRules,
  setFetchMethod,
  setFetchPrivate,
  setFetchSite,
} from "./web-fetch"

/**
 * Groups of tokens: assistants kept in step with each other. The tokens in
 * a group share one set of permissions: the servers they reach, the skills
 * they see, their switches ("Can also", "It may propose") and every level
 * (tools, their groups by argument, web pages, exits, scripts, folders). A
 * change to the group reaches every token in it, except where a token has
 * its own.
 *
 * It works as memories do (memories.ts): what is shared is the owner's, and
 * what an assistant gets by asking is its own. The owner's answer to a
 * request writes the asking token's own level; the group changes only by the
 * owner's hand, on its page or by sharing one of a token's own levels with
 * it (shareWithGroup), or by their yes to a proposal of who is in it
 * (token-group-changes.ts), which never names a level.
 *
 * A group is an `api_token` row marked `isGroup`: its permissions are in the
 * same columns and tables as a token's own, so everything that sets a
 * token's sets a group's. Its grant is empty and it has no value, so nothing
 * signs in with it. A level is the token's own, else its group's, else the
 * one for all tokens.
 *
 * An owner's phone (lib/core/voice/) is in no group: it is no assistant.
 */

export type TokenGroup = {
  id: string
  name: string
  members: Array<{ id: string; name: string }>
}

export async function listTokenGroups(
  ctx: VaultContext,
  client: Prisma.TransactionClient = db(),
): Promise<TokenGroup[]> {
  const rows = await client.apiToken.findMany({
    where: {
      vaultId: ctx.vaultId,
      OR: [{ isGroup: true }, { groupId: { not: null }, revokedAt: null }],
    },
    select: { ...TOKEN_NAME_SELECT, isGroup: true, groupId: true },
    orderBy: { createdAt: "asc" },
  })

  return rows
    .filter((row) => row.isGroup)
    .map((group) => ({
      id: group.id,
      name: tokenName(ctx, group),
      members: rows
        .filter((row) => row.groupId === group.id)
        .map((row) => ({ id: row.id, name: tokenName(ctx, row) })),
    }))
}

async function requireGroup(
  ctx: VaultContext,
  id: string,
  client: Prisma.TransactionClient = db(),
) {
  const group = await client.apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId, isGroup: true },
  })

  if (!group) {
    throw notFound("That group")
  }

  return group
}

/** A token that may be in a group: live, an assistant's, and no group itself. */
async function requireGroupable(
  ctx: VaultContext,
  id: string,
  client: Prisma.TransactionClient = db(),
) {
  const token = await requireLiveToken(ctx, id, client)

  if (token.isGroup) {
    throw notFound("That token")
  }

  if (token.voiceDevice) {
    throw invalid("Your phone's token cannot be in a group.")
  }

  return token
}

/** A member of a group. */
async function requireMember(
  ctx: VaultContext,
  id: string,
  client: Prisma.TransactionClient = db(),
) {
  const token = await requireLiveToken(ctx, id, client)

  if (token.groupId === null) {
    throw new PcpError("state", "This assistant is in no group.")
  }

  return { ...token, groupId: token.groupId }
}

/** Everything one token has, its folders' levels too, given to another. */
async function addEveryLevel(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  sourceId: string,
  targetId: string,
  options?: { metSites?: boolean },
): Promise<void> {
  await addLevelsOf(ctx, tx, sourceId, targetId, options)
  await addFolderLevelsOf(ctx, tx, sourceId, targetId)
}

/** Points a token at its group, with nothing of its own but its levels. */
async function follow(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  tokenId: string,
  groupId: string,
): Promise<void> {
  await tx.folderLevel.deleteMany({ where: { tokenId } })
  await tx.apiToken.update({
    where: { id: tokenId },
    data: { groupId, groupOwn: null },
  })
  await applyGroup(ctx, tx, groupId, tokenId)
}

/** A group's name as it is kept, or words on what is wrong with it. */
export function checkGroupName(input: string): string {
  const name = input.trim()

  if (!name) {
    throw invalid("Give the group a name.")
  }

  if (name.length > 80) {
    throw invalid("Keep the group's name under 80 characters.")
  }

  return name
}

/** The group and its first member, made in the caller's transaction. */
async function makeGroup(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  name: string,
  baseId: string,
): Promise<string> {
  const id = newId()
  const grantId = newId()
  const base = await tx.apiToken.findUniqueOrThrow({
    where: { id: baseId },
    include: { servers: true, skills: true },
  })

  await tx.keyGrant.create({
    data: {
      id: grantId,
      vaultId: ctx.vaultId,
      kind: "api_token",
      kdf: "hkdf",
      kdfParams: JSON.stringify(newHkdfParams()),
      ...blankGrant(),
    },
  })
  await tx.apiToken.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      grantId,
      ...sealedTokenName(ctx, id, name),
      prefix: "",
      isGroup: true,
    },
  })
  await settleReach(ctx, tx, id, {
    servers: {
      all: base.allowAllServers,
      ids: new Set(base.servers.map((link) => link.serverId)),
    },
    skills: {
      all: base.allSkills,
      ids: new Set(base.skills.map((link) => link.skillId)),
    },
    switches: switchesOf(base),
  })
  // The sites it only met stay its own (below): in the group they would
  // hide a block for all tokens from every token that joins.
  await addEveryLevel(ctx, tx, base.id, id, { metSites: false })

  if (base.groupId) {
    await addEveryLevel(ctx, tx, base.groupId, id)
  }

  await tx.apiTokenToolAccess.deleteMany({ where: { tokenId: base.id } })
  await tx.apiTokenToolGroupAccess.deleteMany({ where: { tokenId: base.id } })
  await tx.webFetchRule.deleteMany({
    where: { tokenId: base.id, access: { not: null } },
  })
  await follow(ctx, tx, base.id, id)

  return id
}

/** Puts a token in a group in place of all it had, in the transaction. */
async function join(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  tokenId: string,
  groupId: string,
): Promise<void> {
  await clearAllowances(tx, tokenId)
  await clearLevels(tx, tokenId)
  await follow(ctx, tx, tokenId, groupId)
}

/**
 * A new group with the permissions `baseId` has now, and that token as its
 * first member: nothing changes for it.
 */
export async function createTokenGroup(
  ctx: VaultContext,
  input: { name: string; baseId: string },
): Promise<{ id: string }> {
  return changeTokenGroup(ctx, { group: input, add: [], remove: [] })
}

/**
 * Puts a token in a group: it gets the group's permissions in place of its
 * own (a block of its own goes too), and what it was allowed for a while
 * ends. What should differ is set on its page afterwards.
 */
export async function joinTokenGroup(
  ctx: VaultContext,
  tokenId: string,
  groupId: string,
): Promise<void> {
  await changeTokenGroup(ctx, {
    group: { id: groupId },
    add: [tokenId],
    remove: [],
  })
}

/**
 * Makes a group or takes one, puts tokens in and takes tokens out: all of
 * it or nothing.
 */
export async function changeTokenGroup(
  ctx: VaultContext,
  change: {
    group: { id: string } | { name: string; baseId: string }
    add: string[]
    remove: string[]
  },
  /** Runs first in the transaction: what it throws leaves all as it was. */
  check?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<{ id: string }> {
  const { group } = change
  const name = "id" in group ? null : checkGroupName(group.name)

  return db().$transaction(async (tx) => {
    await check?.(tx)

    const base =
      "id" in group ? null : await requireGroupable(ctx, group.baseId, tx)

    if ("id" in group) {
      await requireGroup(ctx, group.id, tx)
    }

    const joining = await Promise.all(
      change.add.map((id) => requireGroupable(ctx, id, tx)),
    )
    const leaving = await Promise.all(
      change.remove.map((id) => requireMember(ctx, id, tx)),
    )
    const id =
      "id" in group ? group.id : await makeGroup(ctx, tx, name!, base!.id)

    for (const token of joining) {
      if (token.groupId !== id) {
        await join(ctx, tx, token.id, id)
      }
    }

    for (const member of leaving) {
      await standAlone(ctx, tx, member)
    }

    return { id }
  }, LEVELS_TRANSACTION)
}

/** What the group gave it becomes the token's own, and it stands alone. */
async function standAlone(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  member: { id: string; groupId: string },
): Promise<void> {
  await addEveryLevel(ctx, tx, member.groupId, member.id)
  await tx.apiToken.update({
    where: { id: member.id },
    data: { groupId: null, groupOwn: null },
  })
}

/** Takes a token out of its group; it keeps the permissions it has now. */
export async function leaveTokenGroup(
  ctx: VaultContext,
  tokenId: string,
): Promise<void> {
  const member = await requireMember(ctx, tokenId)

  await db().$transaction(
    (tx) => standAlone(ctx, tx, member),
    LEVELS_TRANSACTION,
  )
}

/** Removes a group; every token in it keeps the permissions it has now. */
export async function deleteTokenGroup(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  const group = await requireGroup(ctx, id)

  await db().$transaction(async (tx) => {
    const members = await tx.apiToken.findMany({
      where: { vaultId: ctx.vaultId, groupId: id, revokedAt: null },
      select: { id: true },
    })

    for (const member of members) {
      await standAlone(ctx, tx, { id: member.id, groupId: id })
    }

    // Revoked ones only stop pointing at it.
    await tx.apiToken.updateMany({
      where: { vaultId: ctx.vaultId, groupId: id },
      data: { groupId: null, groupOwn: null },
    })
    await tx.keyGrant.delete({ where: { id: group.grantId } })
  }, LEVELS_TRANSACTION)
}

// ---- What a member has of its own ------------------------------------------

/** What a member may have of its own besides levels. */
export type OwnPart = GroupSwitch | "servers" | "skills"

export function isOwnPart(value: string): value is OwnPart {
  return (
    value === "servers" ||
    value === "skills" ||
    (GROUP_SWITCHES as readonly string[]).includes(value)
  )
}

/** One difference of a member's from its group, for its page. */
export type OwnDifference =
  | { part: GroupSwitch; on: boolean }
  | {
      part: "servers" | "skills"
      /** Every one, or only some; null where it follows the group in that. */
      all: boolean | null
      with: string[]
      without: string[]
    }

/**
 * The servers, skills and switches a token has of its own, by name (skills
 * by `skillNames`, which the caller has at hand). None outside a group.
 */
export async function ownDifferences(
  ctx: VaultContext,
  tokenId: string,
  skillNames: ReadonlyMap<string, string>,
): Promise<OwnDifference[]> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    select: { groupId: true, groupOwn: true },
  })

  if (!token?.groupId) {
    return []
  }

  const own = readGroupOwn(token.groupOwn)
  const group = await db().apiToken.findUniqueOrThrow({
    where: { id: token.groupId },
    select: { allowAllServers: true, allSkills: true },
  })
  const serverNames = new Map(
    (
      await db().mcpServer.findMany({
        where: {
          vaultId: ctx.vaultId,
          id: {
            in: [
              ...Object.keys(own.servers.ids),
              ...(own.servers.picked ?? []),
            ],
          },
        },
        select: SERVER_META_SELECT,
      })
    ).map((server) => [server.id, serverName(ctx, server)]),
  )
  const reach = (
    part: "servers" | "skills",
    names: ReadonlyMap<string, string>,
  ): OwnDifference[] => {
    const named = (has: boolean) =>
      Object.entries(own[part].ids).flatMap(([id, mine]) =>
        mine === has && names.has(id) ? [names.get(id)!] : [],
      )
    const everyInGroup =
      part === "servers" ? group.allowAllServers : group.allSkills
    // Only some of every one: outside that, the group's with its own over it.
    const some = own[part].all === false && everyInGroup
    const picked = (own[part].picked ?? []).flatMap((id) =>
      own[part].ids[id] === undefined && names.has(id) ? [names.get(id)!] : [],
    )
    const difference = {
      part,
      all: own[part].all === true ? true : some ? false : null,
      with: some ? [...named(true), ...picked].sort() : named(true),
      without: some ? [] : named(false),
    }

    return own[part].all === undefined &&
      difference.with.length + difference.without.length === 0
      ? []
      : [difference]
  }

  return [
    ...reach("servers", serverNames),
    ...reach("skills", skillNames),
    ...GROUP_SWITCHES.flatMap((part): OwnDifference[] => {
      const on = own.switches[part]
      return on === undefined ? [] : [{ part, on }]
    }),
  ]
}

/** Gives up one of those: the token takes the group's again. */
export async function followGroupReach(
  ctx: VaultContext,
  tokenId: string,
  part: OwnPart,
): Promise<void> {
  const member = await requireMember(ctx, tokenId)
  const own = readGroupOwn(member.groupOwn)

  if (part === "servers" || part === "skills") {
    own[part] = { ids: {} }
  } else {
    delete own.switches[part]
  }

  await db().$transaction((tx) => writeGroupOwn(ctx, tx, member, own))
}

/** One of a token's levels, as its page names it. */
export type LevelTarget =
  | { kind: "tool"; serverId: string; tool: string }
  | { kind: "tool_group"; id: string }
  | { kind: "method"; key: string }
  | { kind: "site"; key: string }
  | { kind: "private" }
  | { kind: "exit"; id: string }
  | { kind: "folder"; storeId: string; path: string }
  | { kind: "script"; site: string }

/** Takes away a member's own level: it follows its group's. */
export async function followGroupLevel(
  ctx: VaultContext,
  tokenId: string,
  target: LevelTarget,
): Promise<void> {
  await requireMember(ctx, tokenId)

  switch (target.kind) {
    case "tool":
      return clearToolAccess(ctx, tokenId, target.serverId, target.tool)
    case "tool_group":
      return writeGroupLevel(ctx, tokenId, target.id, null)
    case "method":
    case "site":
      return clearFetchRule(ctx, tokenId, target.kind, target.key)
    case "private":
      return clearFetchRule(ctx, tokenId, "private", "private")
    case "exit":
      return clearExitLevel(ctx, tokenId, target.id)
    case "folder":
      return writeFolderLevel(ctx, {
        storeId: target.storeId,
        path: target.path,
        tokenId,
        access: null,
      })
    case "script":
      return removeScriptSite(ctx, tokenId, target.site)
  }
}

/**
 * Shares a member's own level with its group, as a memory is shared: the
 * group takes it, for every token in it without its own, and this token
 * follows the group in it from then on.
 */
export async function shareWithGroup(
  ctx: VaultContext,
  tokenId: string,
  target: LevelTarget,
): Promise<void> {
  const { groupId } = await requireMember(ctx, tokenId)
  const own = <T>(level: T | null | undefined): T => {
    if (level === null || level === undefined) {
      throw new PcpError(
        "state",
        "This assistant has no level of its own there.",
      )
    }

    return level
  }

  // The group first: should the second write fail, nothing is lost.
  switch (target.kind) {
    case "tool": {
      const stored = await loadToolAccess(ctx, tokenId)
      const level = own(stored.own.get(accessKey(target.serverId, target.tool)))
      await writeToolAccess(ctx, groupId, target.serverId, target.tool, level)
      break
    }
    case "tool_group": {
      const levels = await loadGroupLevels(ctx, tokenId)
      await writeGroupLevel(
        ctx,
        groupId,
        target.id,
        own(levels.own.get(target.id)),
      )
      break
    }
    case "method": {
      const { methods } = await listFetchRules(ctx, tokenId)
      const line = methods.find((method) => method.group === target.key)
      await setFetchMethod(ctx, groupId, target.key, own(line?.own))
      break
    }
    case "site": {
      const { sites } = await listFetchRules(ctx, tokenId)
      const line = sites.find((site) => site.host === target.key)
      const level = own(line?.own)

      // By method is no level: most often a site it only met. In the group
      // the line would hide a block for all tokens from every token in it.
      if (level === "default") {
        throw new PcpError(
          "state",
          "This site goes by method here, which is no level to share. To have the whole group follow the methods there, whatever is set for all tokens, set the site to By method on the group's page.",
        )
      }

      await setFetchSite(ctx, groupId, target.key, level)
      break
    }
    case "private": {
      const { privateAddresses } = await listFetchRules(ctx, tokenId)
      await setFetchPrivate(ctx, groupId, own(privateAddresses.own))
      break
    }
    case "exit": {
      const exits = await listExitLevels(ctx, tokenId)
      const line = exits.find((exit) => exit.id === target.id)
      await setExitLevel(ctx, groupId, target.id, own(line?.own))
      break
    }
    case "folder": {
      const { storeId, path } = target
      const levels = await listFolderLevels(ctx, { storeId, tokenId })
      const line = levels.find((level) => level.path === path)
      await writeFolderLevel(ctx, {
        storeId,
        path,
        tokenId: groupId,
        access: own(line?.access),
      })
      break
    }
    case "script": {
      const sites = await listScriptSites(ctx, tokenId)
      const line = own(
        sites.find((each) => each.site === target.site && !each.inGroup),
      )
      await writeScriptAccess(ctx, groupId, line.site, line.access)
      await writeScriptReach(ctx, groupId, line.site, line.reach)
      break
    }
  }

  await followGroupLevel(ctx, tokenId, target)
}
