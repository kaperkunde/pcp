import type { Prisma } from "@/lib/generated/prisma/client"

import type { VaultContext } from "./context"
import { db } from "./db"
import { invalid, notFound, PcpError } from "./errors"
import { parseBuiltinTools, storeBuiltinTools } from "./program-tools"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"

/**
 * What the rest of the core needs of a group of tokens (token-groups.ts,
 * which says what one is): which group a token is in, and what a member
 * gets of its group's servers, skills and switches.
 *
 * Levels are read live, the group's under the token's own. Servers, skills
 * and switches are read in many places, some without the vault's key (a
 * public link checks `shareFiles`), so a member's own columns and links
 * always hold what applies to it, written again whenever the group or the
 * member changes (`applyGroup`). `group_own` says which of them are the
 * member's own, and those a change to the group leaves alone, also where the
 * two happen to agree for a while.
 */

type Client = Prisma.TransactionClient | ReturnType<typeof db>

/** The switches a group shares; "webSearch" is `builtinTools`. */
export const GROUP_SWITCHES = [
  "keepMemories",
  "webFetch",
  "webSearch",
  "runCode",
  "shareFiles",
  "manageEndpoints",
  "manageWrappers",
] as const

export type GroupSwitch = (typeof GROUP_SWITCHES)[number]

/** Which servers (or skills): every one, or these. */
export type Reach = { all: boolean; ids: ReadonlySet<string> }

/**
 * A member's own choice where it differs from its group's: `all` when it
 * chose every one or only some itself, and each server it has (true) or is
 * kept from (false) whatever the group says.
 *
 * `picked` goes with `all: false`: the ones left ticked while the group had
 * every one. They are the group's, not the member's own, so they hold only
 * while the group has every one: a group narrowed to fewer takes them away.
 */
export type OwnReach = {
  all?: boolean
  picked?: string[]
  ids: Record<string, boolean>
}

export type GroupOwn = {
  switches: Partial<Record<GroupSwitch, boolean>>
  servers: OwnReach
  skills: OwnReach
}

function readReach(value: unknown): OwnReach {
  const reach = (value ?? {}) as {
    all?: unknown
    picked?: unknown
    ids?: unknown
  }
  const ids =
    typeof reach.ids === "object" && reach.ids !== null
      ? Object.entries(reach.ids).filter(
          (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
        )
      : []

  return {
    ...(typeof reach.all === "boolean" ? { all: reach.all } : {}),
    ...(Array.isArray(reach.picked)
      ? {
          picked: reach.picked.filter(
            (id): id is string => typeof id === "string",
          ),
        }
      : {}),
    ids: Object.fromEntries(ids),
  }
}

export function readGroupOwn(stored: string | null): GroupOwn {
  let parsed: Record<string, unknown> = {}

  try {
    parsed = (JSON.parse(stored ?? "{}") ?? {}) as Record<string, unknown>
  } catch {
    // An edited export: nothing of its own.
  }

  const switches = (parsed.switches ?? {}) as Record<string, unknown>

  return {
    switches: Object.fromEntries(
      GROUP_SWITCHES.flatMap((name) =>
        typeof switches[name] === "boolean" ? [[name, switches[name]]] : [],
      ),
    ),
    servers: readReach(parsed.servers),
    skills: readReach(parsed.skills),
  }
}

/** What a member reaches: its group's, with its own differences over it. */
export function effectiveReach(
  base: Reach,
  own: OwnReach,
  existing: ReadonlySet<string>,
): Reach {
  if (own.all === true) {
    return { all: true, ids: new Set() }
  }

  const mine = Object.entries(own.ids).filter(([id]) => existing.has(id))
  const kept = new Set(mine.flatMap(([id, has]) => (has ? [id] : [])))
  const without = new Set(mine.flatMap(([id, has]) => (has ? [] : [id])))

  if (base.all) {
    if (own.all === false) {
      const picked = (own.picked ?? []).filter(
        (id) => existing.has(id) && !without.has(id),
      )
      return { all: false, ids: new Set([...picked, ...kept]) }
    }

    if (without.size === 0) {
      return { all: true, ids: new Set() }
    }

    // The group came to reach every one after the owner kept this token from
    // some: "every one but those" is those there are now, never a new one.
    return {
      all: false,
      ids: new Set([...existing].filter((id) => !without.has(id))),
    }
  }

  return {
    all: false,
    ids: new Set(
      [...base.ids, ...kept].filter(
        (id) => existing.has(id) && !without.has(id),
      ),
    ),
  }
}

/** What becomes the member's own when the owner sets its reach to `wanted`. */
export function ownReach(
  base: Reach,
  prior: OwnReach,
  wanted: Reach,
  existing: ReadonlySet<string>,
): OwnReach {
  const now = effectiveReach(base, prior, existing)

  if (
    now.all === wanted.all &&
    (wanted.all ||
      (now.ids.size === wanted.ids.size &&
        [...wanted.ids].every((id) => now.ids.has(id))))
  ) {
    return prior
  }

  if (wanted.all) {
    return base.all ? { ids: {} } : { all: true, ids: {} }
  }

  if (base.all) {
    return {
      all: false,
      picked: [...existing].filter((id) => wanted.ids.has(id)),
      ids: Object.fromEntries(
        [...existing].flatMap((id): Array<[string, boolean]> => {
          if (!wanted.ids.has(id)) return [[id, false]]
          // Its own from when the group lacked it stays its own.
          return prior.ids[id] === true ? [[id, true]] : []
        }),
      ),
    }
  }

  return {
    // What it had of a group with every one, with what changes now.
    ...(prior.all === false
      ? {
          all: false,
          picked: [...existing].filter((id) =>
            wanted.ids.has(id) === now.ids.has(id)
              ? (prior.picked ?? []).includes(id)
              : wanted.ids.has(id),
          ),
        }
      : {}),
    ids: Object.fromEntries(
      [...existing].flatMap((id): Array<[string, boolean]> => {
        const chosen = wanted.ids.has(id)

        // Left as it was: its own stays its own, the group's the group's.
        if (!now.all && chosen === now.ids.has(id)) {
          return id in prior.ids ? [[id, prior.ids[id]!]] : []
        }

        return chosen === base.ids.has(id) ? [] : [[id, chosen]]
      }),
    ),
  }
}

/** The switches as a row holds them. */
export function switchesOf(
  row: Record<Exclude<GroupSwitch, "webSearch">, boolean> & {
    builtinTools: string
  },
): Record<GroupSwitch, boolean> {
  return {
    keepMemories: row.keepMemories,
    webFetch: row.webFetch,
    webSearch: parseBuiltinTools(row.builtinTools).includes("web_search"),
    runCode: row.runCode,
    shareFiles: row.shareFiles,
    manageEndpoints: row.manageEndpoints,
    manageWrappers: row.manageWrappers,
  }
}

function switchColumns({
  webSearch,
  ...switches
}: Record<GroupSwitch, boolean>) {
  return {
    ...switches,
    builtinTools: storeBuiltinTools(webSearch ? ["web_search"] : []),
  }
}

/** The group a token is in; null for one in none. */
export async function groupIdOf(
  tokenId: string,
  client: Client = db(),
): Promise<string | null> {
  const row = await client.apiToken.findUnique({
    where: { id: tokenId },
    select: { groupId: true },
  })

  return row?.groupId ?? null
}

export type GroupRef = { id: string; name: string }

/**
 * The group a live token is in now, for what a group keeps (memories.ts,
 * skills.ts). Read whenever something of the group's is read or written, and
 * inside the transaction of a write: never kept with the token's scope.
 */
export async function groupOf(
  ctx: VaultContext,
  tokenId: string,
  client: Client = db(),
): Promise<GroupRef | null> {
  const token = await client.apiToken.findFirst({
    where: {
      id: tokenId,
      vaultId: ctx.vaultId,
      isGroup: false,
      revokedAt: null,
    },
    select: { groupId: true },
  })

  if (!token?.groupId) {
    return null
  }

  const group = await client.apiToken.findFirst({
    where: { id: token.groupId, vaultId: ctx.vaultId, isGroup: true },
    select: TOKEN_NAME_SELECT,
  })

  return group ? { id: group.id, name: tokenName(ctx, group) } : null
}

/** What an assistant whose token is in no group is told of a group's folder. */
export function inNoGroup(): PcpError {
  return invalid(
    "This token is in no group now, so it has no @group folder. Only the owner puts a token in a group; propose_token_group asks them.",
  )
}

/** Refuses "All tokens" for a level the token's group decides. */
export function groupDecides(): PcpError {
  return new PcpError(
    "state",
    "This assistant's group sets this level, and a group's level wins over the one for all tokens. Change it on the group's page.",
  )
}

const WITH_REACH = {
  servers: { select: { serverId: true } },
  skills: { select: { skillId: true } },
} as const

type ReachRow = {
  allowAllServers: boolean
  allSkills: boolean
  servers: Array<{ serverId: string }>
  skills: Array<{ skillId: string }>
}

function reachOf(row: ReachRow): { servers: Reach; skills: Reach } {
  return {
    servers: {
      all: row.allowAllServers,
      ids: new Set(row.servers.map((link) => link.serverId)),
    },
    skills: {
      all: row.allSkills,
      ids: new Set(row.skills.map((link) => link.skillId)),
    },
  }
}

async function existingIds(
  ctx: Pick<VaultContext, "vaultId">,
  tx: Client,
): Promise<{ servers: Set<string>; skills: Set<string> }> {
  const [servers, skills] = [
    await tx.mcpServer.findMany({
      where: { vaultId: ctx.vaultId },
      select: { id: true },
    }),
    await tx.skill.findMany({
      where: { vaultId: ctx.vaultId, visibility: "shared" },
      select: { id: true },
    }),
  ]

  return {
    servers: new Set(servers.map((row) => row.id)),
    skills: new Set(skills.map((row) => row.id)),
  }
}

async function groupRow(
  ctx: Pick<VaultContext, "vaultId">,
  tx: Client,
  groupId: string,
) {
  const group = await tx.apiToken.findFirst({
    where: { id: groupId, vaultId: ctx.vaultId, isGroup: true },
    include: WITH_REACH,
  })

  if (!group) {
    throw notFound("That group")
  }

  return group
}

/**
 * Writes what applies to a group's members (`only` one of them) into their
 * rows: the group's servers, skills and switches, with each member's own
 * over them. A revoked token is left as it was.
 */
export async function applyGroup(
  ctx: Pick<VaultContext, "vaultId">,
  tx: Prisma.TransactionClient,
  groupId: string,
  only?: string,
): Promise<void> {
  const group = await groupRow(ctx, tx, groupId)
  const members = await tx.apiToken.findMany({
    where: {
      vaultId: ctx.vaultId,
      groupId,
      revokedAt: null,
      ...(only ? { id: only } : {}),
    },
    select: { id: true, groupOwn: true },
  })

  if (members.length === 0) {
    return
  }

  const base = reachOf(group)
  const existing = await existingIds(ctx, tx)

  for (const member of members) {
    const own = readGroupOwn(member.groupOwn)
    const servers = effectiveReach(base.servers, own.servers, existing.servers)
    const skills = effectiveReach(base.skills, own.skills, existing.skills)
    const tokenId = member.id

    await tx.apiToken.update({
      where: { id: tokenId },
      data: {
        allowAllServers: servers.all,
        allSkills: skills.all,
        ...switchColumns({ ...switchesOf(group), ...own.switches }),
      },
    })
    await tx.apiTokenServer.deleteMany({ where: { tokenId } })
    await tx.apiTokenServer.createMany({
      data: [...servers.ids].map((serverId) => ({ tokenId, serverId })),
    })
    await tx.apiTokenSkill.deleteMany({ where: { tokenId } })
    await tx.apiTokenSkill.createMany({
      data: [...skills.ids].map((skillId) => ({ tokenId, skillId })),
    })
  }
}

/**
 * The owner set some of a token's servers, skills or switches: a member
 * keeps what now differs from its group as its own; a group hands it on to
 * its members; any other token has it as it is. Run inside the transaction
 * and before anything else writes them, since it works out what changed.
 */
export async function settleReach(
  ctx: Pick<VaultContext, "vaultId">,
  tx: Prisma.TransactionClient,
  tokenId: string,
  wanted: {
    servers?: Reach
    skills?: Reach
    switches?: Partial<Record<GroupSwitch, boolean | undefined>>
  },
): Promise<void> {
  const token = await tx.apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    include: WITH_REACH,
  })

  if (!token) {
    throw notFound("That token")
  }

  // Undefined leaves a switch alone.
  const switches: Partial<Record<GroupSwitch, boolean>> = Object.fromEntries(
    Object.entries(wanted.switches ?? {}).filter(([, on]) => on !== undefined),
  )

  if (token.groupId === null) {
    if (wanted.servers) {
      await tx.apiTokenServer.deleteMany({ where: { tokenId } })
      await tx.apiTokenServer.createMany({
        data: [...wanted.servers.ids].map((serverId) => ({
          tokenId,
          serverId,
        })),
      })
    }

    if (wanted.skills) {
      await tx.apiTokenSkill.deleteMany({ where: { tokenId } })
      await tx.apiTokenSkill.createMany({
        data: [...wanted.skills.ids].map((skillId) => ({ tokenId, skillId })),
      })
    }

    await tx.apiToken.update({
      where: { id: tokenId },
      data: {
        ...(wanted.servers ? { allowAllServers: wanted.servers.all } : {}),
        ...(wanted.skills ? { allSkills: wanted.skills.all } : {}),
        ...switchColumns({ ...switchesOf(token), ...switches }),
      },
    })

    if (token.isGroup) {
      await applyGroup(ctx, tx, tokenId)
    }

    return
  }

  const group = await groupRow(ctx, tx, token.groupId)
  const base = reachOf(group)
  const existing = await existingIds(ctx, tx)
  const own = readGroupOwn(token.groupOwn)
  const now = switchesOf(token)
  const shared = switchesOf(group)

  for (const name of GROUP_SWITCHES) {
    const chosen = switches[name]

    if (chosen === undefined || chosen === now[name]) {
      continue
    }

    // Back at what the group has: it follows the group again.
    if (chosen === shared[name]) {
      delete own.switches[name]
    } else {
      own.switches[name] = chosen
    }
  }

  if (wanted.servers) {
    own.servers = ownReach(
      base.servers,
      own.servers,
      wanted.servers,
      existing.servers,
    )
  }

  if (wanted.skills) {
    own.skills = ownReach(
      base.skills,
      own.skills,
      wanted.skills,
      existing.skills,
    )
  }

  await writeGroupOwn(ctx, tx, { id: tokenId, groupId: token.groupId }, own)
}

/** Stores what a member has of its own, and what that comes to. */
export async function writeGroupOwn(
  ctx: Pick<VaultContext, "vaultId">,
  tx: Prisma.TransactionClient,
  member: { id: string; groupId: string },
  own: GroupOwn,
): Promise<void> {
  await tx.apiToken.update({
    where: { id: member.id },
    data: { groupOwn: JSON.stringify(own) },
  })
  await applyGroup(ctx, tx, member.groupId, member.id)
}

/**
 * A token that sees only some gets one more, made for it (a server or a
 * skill the owner agreed to when it asked): a member's own, not its
 * group's. Nothing for a token that has every one.
 */
export async function addToReach(
  ctx: Pick<VaultContext, "vaultId">,
  tokenId: string,
  added: { serverId: string } | { skillId: string },
  client?: Prisma.TransactionClient,
): Promise<void> {
  const write = async (tx: Prisma.TransactionClient) => {
    const token = await tx.apiToken.findFirst({
      where: { id: tokenId, vaultId: ctx.vaultId },
    })
    const all = "serverId" in added ? token?.allowAllServers : token?.allSkills

    if (!token || all) {
      return
    }

    if (token.groupId !== null) {
      const own = readGroupOwn(token.groupOwn)
      if ("serverId" in added) {
        own.servers.ids[added.serverId] = true
      } else {
        own.skills.ids[added.skillId] = true
      }
      await tx.apiToken.update({
        where: { id: tokenId },
        data: { groupOwn: JSON.stringify(own) },
      })
    }

    if ("serverId" in added) {
      const { serverId } = added
      await tx.apiTokenServer.upsert({
        where: { tokenId_serverId: { tokenId, serverId } },
        create: { tokenId, serverId },
        update: {},
      })
    } else {
      const { skillId } = added
      await tx.apiTokenSkill.upsert({
        where: { tokenId_skillId: { tokenId, skillId } },
        create: { tokenId, skillId },
        update: {},
      })
    }
  }

  await (client ? write(client) : db().$transaction(write))
}
