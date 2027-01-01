import type { Prisma } from "@/lib/generated/prisma/client"

import { requireLiveToken, requireToken } from "./api-tokens"
import { canRereadTools } from "./catalogue"
import {
  accessOf,
  defaultToolAccess,
  TOOL_ACCESS_LEVELS,
  TOOL_LEVELS,
  type ToolAccess,
  type ToolLevel,
} from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { byServerName, openServer } from "./server-meta"
import { openTools, TOOL_ABOUT_SELECT, byToolName } from "./tool-rows"
import { invalid, notFound } from "./errors"
import { newId } from "./ids"
import { getServer } from "./servers"
import { openRuleKey, sealedRuleKey } from "./fetch-rule-keys"
import { groupDecides, settleReach } from "./token-group-rows"
import { loadGroupings, loadGroupLevels } from "./tool-groups/rows"
import { levelNameKeys, openLevelName, sealedLevelName } from "./level-names"

/**
 * What each API token may do with each tool: allowed, ask (the default) or
 * blocked. A level is the token's own, or the tool's level for all tokens
 * ("All tokens" on a token's page), and the token's own wins: a specific
 * line beats the general one. Between the two, a token in a group follows
 * the group's level (lib/core/token-groups.ts). A tool with none asks first
 * (lib/core/permissions.ts), and the owner's answer there can settle it for
 * the token for good.
 *
 * A token's own `ask` is only stored while there is a level for all tokens
 * for it to override; otherwise ask is the absence of a row. In a group it
 * is always stored: it holds whatever the group's level becomes. So is one
 * on the owner's phone for a tool that starts at allowed there
 * (`defaultToolAccess`).
 *
 * A stored level may also be "agent" (Agent approves, #237): a call at it
 * gets "ask" (`effectiveAccess`), and only the owner's AI agent's review
 * looks for it (`effectiveLevel`). An older PCP reads it as no level.
 */

export type TokenToolAccess = {
  name: string
  title: string | null
  /** What applies: the token's own level, else its group's, else all tokens'. */
  access: ToolLevel
  /** The token's own level, when it has one. */
  own: ToolLevel | null
  /** The level of the group of tokens it is in, when that has one. */
  group: ToolLevel | null
  /** The level for all tokens, when there is one. */
  shared: ToolLevel | null
  /** The groups the tool's level depends on, each with its levels (#232). */
  groups?: Array<{
    id: string
    name: string
    own: ToolAccess | null
    group: ToolAccess | null
    shared: ToolAccess | null
  }>
}

/** A token's own levels, its group's and all tokens', keyed by accessKey(). */
export type StoredAccess = {
  own: Map<string, ToolLevel>
  group: Map<string, ToolLevel>
  shared: Map<string, ToolLevel>
  /** Whether it is the owner's phone, which starts with a level of its own. */
  voiceDevice: boolean
}

export type TokenServerAccess = {
  id: string
  name: string
  slug: string
  enabled: boolean
  /** Whether the owner can read its tools again from here. */
  refreshable: boolean
  tools: TokenToolAccess[]
}

/** Copying a token's levels seals each again: more than Prisma's 5 seconds. */
export const LEVELS_TRANSACTION = { maxWait: 10_000, timeout: 60_000 }

export function accessKey(serverId: string, toolName: string): string {
  return `${serverId}/${toolName}`
}

export function parseToolAccess(value: string): ToolAccess {
  if ((TOOL_ACCESS_LEVELS as readonly string[]).includes(value)) {
    return value as ToolAccess
  }

  throw invalid("Choose Allowed, Ask you first or Blocked.")
}

/**
 * A level the owner chose on their own pages: one of the three, or Agent
 * approves while their AI agent reviews requests (`agentOn`).
 */
export function parseToolLevel(value: string, agentOn: boolean): ToolLevel {
  if (value === "agent") {
    if (!agentOn) {
      throw invalid(
        "Agent approves needs your AI agent reviewing requests: set it up on Settings → AI agent.",
      )
    }

    return "agent"
  }

  return parseToolAccess(value)
}

function isLevel(value: string): value is ToolLevel {
  return (TOOL_LEVELS as readonly string[]).includes(value)
}

function levelMap(
  rows: Array<{ serverId: string; name: string; access: string }>,
): Map<string, ToolLevel> {
  return new Map(
    rows.flatMap((row) =>
      isLevel(row.access)
        ? [[accessKey(row.serverId, row.name), row.access] as const]
        : [],
    ),
  )
}

/**
 * A level's tool name is kept as a keyed hash with the name sealed beside
 * it (#96): every stored level is opened here, so a lookup is by the name
 * itself; one in the database is by the hash (levelNameKeys).
 */
const ACCESS_SELECT = {
  serverId: true,
  toolName: true,
  sealed: true,
  access: true,
} as const

/** Every stored level for one token: its own, its group's, all tokens'. */
export async function loadToolAccess(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<StoredAccess> {
  const token = await client.apiToken.findUnique({
    where: { id: tokenId },
    select: { groupId: true, voiceDevice: true },
  })
  const groupId = token?.groupId ?? null
  const [rows, shared] = await Promise.all([
    client.apiTokenToolAccess.findMany({
      where: { tokenId: { in: groupId ? [tokenId, groupId] : [tokenId] } },
      select: { ...ACCESS_SELECT, tokenId: true },
    }),
    client.vaultToolAccess.findMany({
      where: { vaultId: ctx.vaultId },
      select: ACCESS_SELECT,
    }),
  ])

  const levelsOf = (id: string) =>
    levelMap(
      rows
        .filter((row) => row.tokenId === id)
        .map((row) => ({
          serverId: row.serverId,
          access: row.access,
          name: openLevelName(
            ctx,
            "api_token_tool_access",
            `${id}:${row.serverId}`,
            { key: row.toolName, sealed: row.sealed },
          ),
        })),
    )

  return {
    own: levelsOf(tokenId),
    group: groupId ? levelsOf(groupId) : new Map(),
    shared: levelMap(
      shared.map((row) => ({
        serverId: row.serverId,
        access: row.access,
        name: openLevelName(ctx, "vault_tool_access", row.serverId, {
          key: row.toolName,
          sealed: row.sealed,
        }),
      })),
    ),
    voiceDevice: token?.voiceDevice ?? false,
  }
}

/**
 * The level that applies: the token's own, its group's, all tokens', or the
 * one a tool starts at.
 */
export function effectiveLevel(
  stored: StoredAccess,
  serverId: string,
  toolName: string,
): ToolLevel {
  const key = accessKey(serverId, toolName)

  return (
    stored.own.get(key) ??
    stored.group.get(key) ??
    stored.shared.get(key) ??
    defaultToolAccess(toolName, stored.voiceDevice)
  )
}

/** What a call of the tool gets: its level, with Agent approves asking. */
export function effectiveAccess(
  stored: StoredAccess,
  serverId: string,
  toolName: string,
): ToolAccess {
  return accessOf(effectiveLevel(stored, serverId, toolName))
}

/**
 * Stores one of the token's own levels without checking the tool is in the
 * catalogue: the permission flow calls this with a tool it just ran.
 */
export async function writeToolAccess(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  toolName: string,
  access: ToolLevel,
): Promise<void> {
  const names = levelNameKeys(ctx, serverId, toolName)

  const token = await db().apiToken.findUnique({
    where: { id: tokenId },
    select: { groupId: true, voiceDevice: true },
  })

  if (
    access === "ask" &&
    !token?.groupId &&
    defaultToolAccess(toolName, token?.voiceDevice ?? false) === "ask"
  ) {
    // Ask needs a row only to override a level for all tokens.
    const shared = await db().vaultToolAccess.findFirst({
      where: { serverId, toolName: { in: names } },
      select: { access: true },
    })

    if (!shared) {
      await db().apiTokenToolAccess.deleteMany({
        where: { tokenId, serverId, toolName: { in: names } },
      })
      return
    }
  }

  const { key, sealed } = sealedLevelName(
    ctx,
    "api_token_tool_access",
    `${tokenId}:${serverId}`,
    serverId,
    toolName,
  )

  await db().$transaction([
    // One from before, in plain text, gives way to the sealed one.
    db().apiTokenToolAccess.deleteMany({
      where: { tokenId, serverId, toolName, sealed: null },
    }),
    db().apiTokenToolAccess.upsert({
      where: {
        tokenId_serverId_toolName: { tokenId, serverId, toolName: key },
      },
      create: { tokenId, serverId, toolName: key, sealed, access },
      update: { access },
    }),
  ])
}

/** Takes away the token's own level: it follows its group, or all tokens. */
export async function clearToolAccess(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  toolName: string,
): Promise<void> {
  await db().apiTokenToolAccess.deleteMany({
    where: {
      tokenId,
      serverId,
      toolName: { in: levelNameKeys(ctx, serverId, toolName) },
    },
  })
}

export async function setToolAccess(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  toolName: string,
  access: ToolLevel,
): Promise<void> {
  await requireLiveToken(ctx, tokenId)
  const server = await getServer(ctx, serverId)

  if (!server.tools.some((tool) => tool.name === toolName)) {
    throw notFound("That tool")
  }

  await writeToolAccess(ctx, tokenId, serverId, toolName, access)
}

/** One level, the token's own, for every tool the server has now. */
export async function setServerToolAccess(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  access: ToolLevel,
): Promise<void> {
  const { groupId, voiceDevice } = await requireLiveToken(ctx, tokenId)
  const server = await getServer(ctx, serverId)
  // Ask is stored only where it overrides a level for all tokens or the one
  // the tool starts at, and always in a group.
  const overridden =
    access === "ask" && groupId === null
      ? new Set(
          (
            await db().vaultToolAccess.findMany({
              where: { serverId },
              select: { toolName: true, sealed: true },
            })
          ).map((row) =>
            openLevelName(ctx, "vault_tool_access", serverId, {
              key: row.toolName,
              sealed: row.sealed,
            }),
          ),
        )
      : null
  const names = server.tools
    .map((tool) => tool.name)
    .filter(
      (name) =>
        overridden === null ||
        overridden.has(name) ||
        defaultToolAccess(name, voiceDevice) !== "ask",
    )

  await db().$transaction([
    db().apiTokenToolAccess.deleteMany({ where: { tokenId, serverId } }),
    ...(names.length > 0
      ? [
          db().apiTokenToolAccess.createMany({
            data: names.map((name) => {
              const { key, sealed } = sealedLevelName(
                ctx,
                "api_token_tool_access",
                `${tokenId}:${serverId}`,
                serverId,
                name,
              )
              return { tokenId, serverId, toolName: key, sealed, access }
            }),
          }),
        ]
      : []),
  ])
}

/**
 * The "All tokens" box on a tool's row. Ticked, the level that applies to
 * this token now becomes the tool's level for every token, and the token's
 * own level goes (other tokens' own levels still win over it). Unticked,
 * the level for all tokens goes and this token keeps what it had as its
 * own, so nothing changes for it.
 */
export async function setToolAccessShared(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  toolName: string,
  shared: boolean,
): Promise<void> {
  await requireLiveToken(ctx, tokenId)
  const server = await getServer(ctx, serverId)

  if (!server.tools.some((tool) => tool.name === toolName)) {
    throw notFound("That tool")
  }

  const stored = await loadToolAccess(ctx, tokenId)

  if (stored.group.has(accessKey(serverId, toolName))) {
    throw groupDecides()
  }

  const level = effectiveLevel(stored, serverId, toolName)
  const names = levelNameKeys(ctx, serverId, toolName)
  const own = { tokenId, serverId, toolName: { in: names } }

  if (shared) {
    const { key, sealed } = sealedLevelName(
      ctx,
      "vault_tool_access",
      serverId,
      serverId,
      toolName,
    )

    await db().$transaction([
      // One from before, in plain text, gives way to the sealed one.
      db().vaultToolAccess.deleteMany({
        where: { serverId, toolName, sealed: null },
      }),
      db().vaultToolAccess.upsert({
        where: { serverId_toolName: { serverId, toolName: key } },
        create: {
          vaultId: ctx.vaultId,
          serverId,
          toolName: key,
          sealed,
          access: level,
        },
        update: { access: level },
      }),
      db().apiTokenToolAccess.deleteMany({ where: own }),
    ])
    return
  }

  const mine = sealedLevelName(
    ctx,
    "api_token_tool_access",
    `${tokenId}:${serverId}`,
    serverId,
    toolName,
  )

  await db().$transaction([
    db().vaultToolAccess.deleteMany({
      where: { serverId, toolName: { in: names } },
    }),
    db().apiTokenToolAccess.deleteMany({ where: own }),
    ...(level !== defaultToolAccess(toolName, stored.voiceDevice)
      ? [
          db().apiTokenToolAccess.create({
            data: {
              tokenId,
              serverId,
              toolName: mine.key,
              sealed: mine.sealed,
              access: level,
            },
          }),
        ]
      : []),
  ])
}

/**
 * Gives one token (or group of tokens) the levels another has and it lacks:
 * its tools', their groups' (#232), and its web fetch lines. What it has of
 * its own stays. A site it only met, following the methods, is no level: it
 * takes the other's. Without `metSites` the sites the source only met stay
 * behind too: such a line hides the level for all tokens, so in a group it
 * would undo a block of the owner's for every token there.
 */
export async function addLevelsOf(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  sourceId: string,
  targetId: string,
  { metSites = true }: { metSites?: boolean } = {},
): Promise<void> {
  // A name is sealed to its token's row: sealed again for the copy.
  const toolRows = async (tokenId: string) =>
    (await tx.apiTokenToolAccess.findMany({ where: { tokenId } })).map(
      (row) => ({
        serverId: row.serverId,
        access: row.access,
        name: openLevelName(
          ctx,
          "api_token_tool_access",
          `${tokenId}:${row.serverId}`,
          { key: row.toolName, sealed: row.sealed },
        ),
      }),
    )
  const tools = new Set(
    (await toolRows(targetId)).map((row) => accessKey(row.serverId, row.name)),
  )

  await tx.apiTokenToolAccess.createMany({
    data: (await toolRows(sourceId))
      .filter((row) => !tools.has(accessKey(row.serverId, row.name)))
      .map(({ serverId, name, access }) => {
        const { key, sealed } = sealedLevelName(
          ctx,
          "api_token_tool_access",
          `${targetId}:${serverId}`,
          serverId,
          name,
        )
        return { tokenId: targetId, serverId, toolName: key, sealed, access }
      }),
  })

  const groups = new Set(
    (
      await tx.apiTokenToolGroupAccess.findMany({
        where: { tokenId: targetId },
      })
    ).map((row) => row.groupId),
  )

  await tx.apiTokenToolGroupAccess.createMany({
    data: (
      await tx.apiTokenToolGroupAccess.findMany({
        where: { tokenId: sourceId },
      })
    )
      .filter((row) => !groups.has(row.groupId))
      .map(({ groupId, access }) => ({ tokenId: targetId, groupId, access })),
  })

  const fetchRules = async (tokenId: string) =>
    (
      await tx.webFetchRule.findMany({
        where: { vaultId: ctx.vaultId, tokenId },
      })
    ).map((rule) => ({ ...rule, opened: openRuleKey(ctx, rule) }))
  const has = new Map(
    (await fetchRules(targetId)).map((rule) => [
      `${rule.kind}\n${rule.opened}`,
      rule,
    ]),
  )

  for (const rule of await fetchRules(sourceId)) {
    if (!metSites && rule.access === null) {
      continue
    }

    const mine = has.get(`${rule.kind}\n${rule.opened}`)

    if (!mine) {
      const id = newId()
      await tx.webFetchRule.create({
        data: {
          id,
          vaultId: ctx.vaultId,
          tokenId: targetId,
          scope: targetId,
          kind: rule.kind,
          // A site's key is sealed to its row: sealed again for the copy.
          ...sealedRuleKey(ctx, id, rule.kind, rule.opened),
          access: rule.access,
          addedBy: rule.addedBy,
        },
      })
    } else if (mine.access === null && rule.access !== null) {
      await tx.webFetchRule.update({
        where: { id: mine.id },
        data: { access: rule.access },
      })
    }
  }
}

/**
 * Takes away a token's own levels. Its folders' are not among them
 * (storage/folder-levels.ts), nor what it was allowed for a while.
 */
export async function clearLevels(
  tx: Prisma.TransactionClient,
  tokenId: string,
): Promise<void> {
  const where = { tokenId }

  await tx.apiTokenToolAccess.deleteMany({ where })
  await tx.apiTokenToolGroupAccess.deleteMany({ where })
  await tx.webFetchRule.deleteMany({ where })
}

/** Ends what a token was allowed for a while (allowances.ts). */
export async function clearAllowances(
  tx: Prisma.TransactionClient,
  tokenId: string,
): Promise<void> {
  const where = { tokenId }

  await tx.apiTokenToolAllowance.deleteMany({ where })
  await tx.apiTokenSessionAllowance.deleteMany({ where })
  await tx.apiTokenSiteAllowance.deleteMany({ where })
}

/**
 * Makes one token reach the same servers, see the same skills, and have the
 * same tool levels and web fetch levels of its own, as another (what that
 * one has through its group included). What the target had before is
 * replaced, not merged; levels for all tokens apply to both already.
 */
export async function copyTokenAccess(
  ctx: VaultContext,
  targetId: string,
  sourceId: string,
): Promise<void> {
  if (targetId === sourceId) {
    throw invalid("Choose a different token to copy from.")
  }

  const target = await requireLiveToken(ctx, targetId)

  if (target.isGroup || target.groupId !== null) {
    throw invalid(
      "This token shares its group's permissions. Take it out of the group first.",
    )
  }

  const source = await db().apiToken.findFirst({
    where: { id: sourceId, vaultId: ctx.vaultId, isGroup: false },
    include: { servers: true, skills: true },
  })

  if (!source) {
    throw notFound("The token to copy from")
  }

  await db().$transaction(async (tx) => {
    await settleReach(ctx, tx, targetId, {
      servers: {
        all: source.allowAllServers,
        ids: new Set(source.servers.map((link) => link.serverId)),
      },
      skills: {
        all: source.allSkills,
        ids: new Set(source.skills.map((link) => link.skillId)),
      },
    })
    // What the token was allowed for a while goes with the rest of what it
    // had; the source's were answers to its own requests and stay its own.
    await clearLevels(tx, targetId)
    await clearAllowances(tx, targetId)
    await addLevelsOf(ctx, tx, sourceId, targetId)

    if (source.groupId) {
      await addLevelsOf(ctx, tx, source.groupId, targetId)
    }
  }, LEVELS_TRANSACTION)
}

/** The servers a token reaches, each with every tool and its level. */
export async function listTokenToolAccess(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<TokenServerAccess[]> {
  await requireToken(ctx, tokenId, client)
  const token = await client.apiToken.findUniqueOrThrow({
    where: { id: tokenId },
    include: { servers: { select: { serverId: true } } },
  })
  const servers = await client.mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      ...(token.allowAllServers
        ? {}
        : { id: { in: token.servers.map((link) => link.serverId) } }),
    },
    include: {
      tools: { select: TOOL_ABOUT_SELECT },
    },
  })
  const stored = await loadToolAccess(ctx, tokenId, client)
  const groupings = await loadGroupings(
    ctx,
    servers.map((server) => server.id),
    client,
  )
  const groupLevels = await loadGroupLevels(ctx, tokenId, client)

  return servers
    .map((row) => ({
      ...openServer(ctx, row),
      tools: openTools(ctx, row.tools).sort(byToolName),
    }))
    .sort(byServerName)
    .map((server) => ({
      id: server.id,
      name: server.name,
      slug: server.slug,
      enabled: server.enabled,
      refreshable: canRereadTools(server),
      tools: server.tools.map((tool) => {
        const key = accessKey(server.id, tool.name)

        return {
          name: tool.name,
          title: tool.title,
          access: effectiveLevel(stored, server.id, tool.name),
          own: stored.own.get(key) ?? null,
          group: stored.group.get(key) ?? null,
          shared: stored.shared.get(key) ?? null,
          ...(groupings.get(key)
            ? {
                groups: groupings.get(key)!.groups.map((group) => ({
                  id: group.id,
                  name: group.name,
                  own: groupLevels.own.get(group.id) ?? null,
                  group: groupLevels.group.get(group.id) ?? null,
                  shared: groupLevels.shared.get(group.id) ?? null,
                })),
              }
            : {}),
        }
      }),
    }))
}
