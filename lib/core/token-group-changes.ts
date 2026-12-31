import type { Prisma } from "@/lib/generated/prisma/client"

import type { ToolLevel } from "./constants"
import { FETCH_METHOD_LABELS, TOOL_LEVEL_LABELS } from "./constants"
import type { VaultContext } from "./context"
import { listScriptSites } from "./browser-scripts"
import { db } from "./db"
import { invalid, isPcpError, PcpError } from "./errors"
import { hiddenCharacter } from "./memories"
import { tokenIsLive, visible } from "./permission-rules"
import { listSharedSkills } from "./skills"
import { listFolderLevels } from "./storage/folder-levels"
import { listStores } from "./storage/roots"
import {
  GROUP_SWITCHES,
  switchesOf,
  type GroupSwitch,
} from "./token-group-rows"
import {
  changeTokenGroup,
  checkGroupName,
  listTokenGroups,
} from "./token-groups"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"
import { listTokenToolAccess } from "./tool-access"
import { listFetchRules } from "./web-fetch"

/**
 * An assistant's proposal about groups of tokens (token-groups.ts): a new
 * group made from one token's permissions, tokens to add to a group, or
 * tokens to take out (propose_token_group). It is a `token_group_change`
 * request that always asks, whatever the token's levels, and is no tool
 * call, so the owner's AI agent never answers it. The owner's page names
 * every token it is about with what each one gains and loses, and the yes
 * makes only that, while it is still so: what each token would gain and
 * lose is worked out again first, and anything that moved refuses it.
 *
 * An assistant reads the names of the owner's tokens and groups, and which
 * token is in which group (list_token_groups): never a token's value or id,
 * and never what a token may do. What a proposal would change for each one
 * is the owner's to read (`ownerOnly` in permissions.ts).
 */

export const MAX_GROUP_CHANGE_TOKENS = 50
export const MAX_GROUP_CHANGE_NOTE = 300

type Named = { id: string; name: string }

/** What a change does to one token, in the owner's words. */
export type TokenEffect = {
  name: string
  change: "starts" | "joins" | "leaves"
  /** Another group it leaves for this one. */
  from: string | null
  gains: string[]
  loses: string[]
  /** Different, but neither more nor less. */
  changes: string[]
}

export type TokenGroupChangeAsk = {
  /** The group; id null for one it makes. */
  group: { id: string | null; name: string }
  /** The token a new group starts from. */
  base: Named | null
  add: Named[]
  remove: Named[]
  /** Why, in the assistant's words. */
  note: string
  /** What the owner is shown, and what has to hold still when they agree. */
  effects: TokenEffect[]
}

export type TokenGroupShown = {
  effects: TokenEffect[]
  /** It would come out differently now: nothing here can be made. */
  moved: boolean
}

// ---- What an assistant reads ------------------------------------------------

type TokenListed = Named & { groupId: string | null }

/** The live tokens of assistants, which a group can hold. */
export async function groupableTokens(
  ctx: VaultContext,
  client: Prisma.TransactionClient = db(),
): Promise<TokenListed[]> {
  const rows = await client.apiToken.findMany({
    where: {
      vaultId: ctx.vaultId,
      isGroup: false,
      voiceDevice: false,
      revokedAt: null,
    },
    select: {
      ...TOKEN_NAME_SELECT,
      groupId: true,
      revokedAt: true,
      expiresAt: true,
    },
    orderBy: { createdAt: "asc" },
  })

  return rows
    .filter((row) => tokenIsLive(row))
    .map((row) => ({
      id: row.id,
      name: tokenName(ctx, row),
      groupId: row.groupId,
    }))
}

export type TokenGroupsRead = {
  tokens: Array<{ name: string; group: string | null; this_token: boolean }>
  groups: string[]
}

/** The owner's tokens and groups by name: nothing of what they may do. */
export async function tokenGroupsForAssistant(
  ctx: VaultContext,
  tokenId: string,
): Promise<TokenGroupsRead> {
  const groups = await listTokenGroups(ctx)
  const names = new Map(groups.map((group) => [group.id, group.name]))

  return {
    tokens: (await groupableTokens(ctx)).map((token) => ({
      name: token.name,
      group: token.groupId ? (names.get(token.groupId) ?? null) : null,
      this_token: token.id === tokenId,
    })),
    groups: groups.map((group) => group.name),
  }
}

// ---- What a change does -----------------------------------------------------

/** A level's place from least to most; a site's "default" has none. */
const RANK: Record<ToolLevel, number> = {
  blocked: 0,
  ask: 1,
  agent: 2,
  allowed: 3,
}

const SWITCH_LABELS: Record<GroupSwitch, string> = {
  keepMemories: "Keep memories",
  webFetch: "Read web pages",
  webSearch: "Search the web",
  runCode: "Run code",
  shareFiles: "Move files by link",
  manageEndpoints: "Manage API endpoints",
  manageWrappers: "Propose wrappers",
}

type SiteLevel = ToolLevel | "default"

const siteLabel = (level: SiteLevel) =>
  level === "default" ? "by method" : TOOL_LEVEL_LABELS[level]

type Permissions = Awaited<ReturnType<typeof permissionsOf>>

/**
 * All a token (or a group) has, as it comes out now. `asGroup`: what a
 * group made from this token would have, which leaves out the sites it only
 * met (createTokenGroup).
 */
async function permissionsOf(
  ctx: VaultContext,
  id: string,
  { asGroup = false } = {},
  client: Prisma.TransactionClient = db(),
) {
  const row = await client.apiToken.findFirstOrThrow({
    where: { id, vaultId: ctx.vaultId },
    include: { skills: { select: { skillId: true } } },
  })
  const servers = await listTokenToolAccess(ctx, id, client)
  const web = await listFetchRules(ctx, id, client)
  const scripts = await listScriptSites(ctx, id, client)
  const folders = await listFolderLevels(ctx, {}, client)
  // All tokens' first, then the group's, then its own, which wins.
  const folderLevels = new Map(
    [null, row.groupId, id].flatMap((scope, at) =>
      at === 1 && scope === null
        ? []
        : folders
            .filter((level) => level.tokenId === scope)
            .map(
              (level) =>
                [`${level.storeId}\n${level.path}`, level.access] as const,
            ),
    ),
  )

  return {
    switches: switchesOf(row),
    everyServer: row.allowAllServers,
    everySkill: row.allSkills,
    skills: new Set(row.skills.map((link) => link.skillId)),
    servers: new Map(servers.map((server) => [server.id, server])),
    methods: new Map(web.methods.map((line) => [line.group, line.access])),
    sites: new Map(
      web.sites.map((site): [string, SiteLevel] => [
        site.host,
        asGroup && site.own === "default"
          ? (site.inGroup ?? site.shared ?? "default")
          : site.level,
      ]),
    ),
    privateAddresses: web.privateAddresses.access,
    exits: new Map(web.exits.map((exit) => [exit.id, exit])),
    scripts: new Map(scripts.map((line) => [line.site, line])),
    folders: folderLevels,
  }
}

/**
 * What being in a group brings beside its permissions: the memories and
 * skills it keeps (memories.ts, skills.ts), those written later too, so
 * said of every group, also one that keeps none yet.
 */
const KEPT = (group: string) =>
  `The memories and skills the group ${group} keeps, to read, change and delete without asking`

/** The level a folder comes out at: the nearest one's, or no limit. */
function folderLevel(
  levels: ReadonlyMap<string, ToolLevel>,
  key: string,
): ToolLevel | null {
  const [store, path = ""] = key.split("\n")
  const parts = path.split("/")

  for (let length = parts.length; length >= 0; length--) {
    const level = levels.get(`${store}\n${parts.slice(0, length).join("/")}`)
    if (level) return level
  }

  return null
}

const union = <K>(...maps: Array<Iterable<K>>): K[] => [
  ...new Set(maps.flatMap((each) => [...each])),
]

/** What a token that has `before` gains and loses by getting `after`. */
function difference(
  before: Permissions,
  after: Permissions,
  names: { skills: Map<string, string>; stores: Map<string, string> },
): Pick<TokenEffect, "gains" | "loses" | "changes"> {
  const gains: string[] = []
  const loses: string[] = []
  const changes: string[] = []
  const put = (more: number, line: string) =>
    (more > 0 ? gains : more < 0 ? loses : changes).push(line)
  const level = (label: string, from: ToolLevel, to: ToolLevel) => {
    if (from !== to) {
      put(
        RANK[to] - RANK[from],
        `${label}: ${TOOL_LEVEL_LABELS[from]} → ${TOOL_LEVEL_LABELS[to]}`,
      )
    }
  }
  const has = (label: string, from: boolean, to: boolean) => {
    if (from !== to) {
      put(to ? 1 : -1, label)
    }
  }

  // Servers, and each one's tools by what they were and become.
  has(
    "Every server, also ones you add later",
    before.everyServer,
    after.everyServer,
  )

  for (const id of union(before.servers.keys(), after.servers.keys())) {
    const from = before.servers.get(id)
    const to = after.servers.get(id)
    const { name } = (to ?? from)!
    const moved = new Map<string, { more: number; tools: string[] }>()

    has(`The server ${name}`, from !== undefined, to !== undefined)

    for (const tool of (to ?? from)!.tools) {
      const was = from?.tools.find((each) => each.name === tool.name)
      const is = to?.tools.find((each) => each.name === tool.name)
      const more =
        (is ? RANK[is.access] : RANK.blocked) -
        (was ? RANK[was.access] : RANK.blocked)

      if (more !== 0) {
        const words =
          was && is
            ? `${TOOL_LEVEL_LABELS[was.access]} → ${TOOL_LEVEL_LABELS[is.access]}`
            : is
              ? TOOL_LEVEL_LABELS[is.access]
              : `was ${TOOL_LEVEL_LABELS[was!.access]}`
        const entry = moved.get(words) ?? { more, tools: [] }
        entry.tools.push(tool.name)
        moved.set(words, entry)
      }

      // Levels by the arguments' values: with none, the tool's own counts.
      for (const group of (is ?? was)!.groups ?? []) {
        const of = (each: typeof is) => {
          const found = each?.groups?.find((one) => one.id === group.id)
          return found?.own ?? found?.group ?? found?.shared ?? null
        }
        const [had, gets] = [of(was), of(is)]

        if (had !== gets) {
          level(
            `${name}/${tool.name} for ${group.name}`,
            had ?? was?.access ?? "blocked",
            gets ?? is?.access ?? "blocked",
          )
        }
      }
    }

    for (const [words, { more, tools }] of moved) {
      put(more, `${name}, ${words}: ${tools.join(", ")}`)
    }
  }

  has(
    "Every skill, also ones you add later",
    before.everySkill,
    after.everySkill,
  )

  for (const [id, name] of names.skills) {
    has(
      `The skill ${name}`,
      before.everySkill || before.skills.has(id),
      after.everySkill || after.skills.has(id),
    )
  }

  for (const name of GROUP_SWITCHES) {
    has(SWITCH_LABELS[name], before.switches[name], after.switches[name])
  }

  for (const [method, from] of before.methods) {
    level(
      `Web pages, ${FETCH_METHOD_LABELS[method].label}`,
      from,
      after.methods.get(method)!,
    )
  }

  for (const host of union(before.sites.keys(), after.sites.keys()).sort()) {
    const from = before.sites.get(host) ?? "default"
    const to = after.sites.get(host) ?? "default"

    if (from === to) continue

    // By method is as much as each method allows, before and after.
    const moves = [...before.methods].map(
      ([method, access]) =>
        RANK[to === "default" ? after.methods.get(method)! : to] -
        RANK[from === "default" ? access : from],
    )
    const more = moves.some((move) => move > 0)
    const less = moves.some((move) => move < 0)

    put(
      more === less ? 0 : more ? 1 : -1,
      `The site ${host}: ${siteLabel(from)} → ${siteLabel(to)}`,
    )
  }

  level(
    "Private addresses on your network",
    before.privateAddresses,
    after.privateAddresses,
  )

  for (const [id, exit] of before.exits) {
    level(
      `The exit ${exit.name}`,
      exit.access,
      after.exits.get(id)?.access ?? "blocked",
    )
  }

  for (const site of union(
    before.scripts.keys(),
    after.scripts.keys(),
  ).sort()) {
    const from = before.scripts.get(site)
    const to = after.scripts.get(site)
    const only = (a: string[] = [], b: string[] = []) =>
      a.filter((host) => !b.includes(host))
    const [more, fewer] = [
      only(to?.reach, from?.reach),
      only(from?.reach, to?.reach),
    ]

    level(`Scripts at ${site}`, from?.access ?? "ask", to?.access ?? "ask")
    if (more.length > 0) {
      put(1, `Scripts at ${site} may reach ${more.join(", ")}`)
    }
    if (fewer.length > 0) {
      put(-1, `Scripts at ${site} may reach ${fewer.join(", ")}`)
    }
  }

  for (const key of union(before.folders.keys(), after.folders.keys()).sort()) {
    const from = folderLevel(before.folders, key)
    const to = folderLevel(after.folders, key)
    const [store, path] = key.split("\n")

    // No level on a folder leaves the tool's: as much as Allowed does.
    if (from !== to) {
      const words = (each: ToolLevel | null) =>
        each ? TOOL_LEVEL_LABELS[each] : "no level"
      put(
        RANK[to ?? "allowed"] - RANK[from ?? "allowed"],
        `The folder ${path || "/"} in ${names.stores.get(store!) ?? "a store"}: ${words(from)} → ${words(to)}`,
      )
    }
  }

  return { gains, loses, changes }
}

/** What the change does to each token it is about, as things are now. */
async function effectsOf(
  ctx: VaultContext,
  ask: Pick<TokenGroupChangeAsk, "group" | "base" | "add" | "remove">,
  client: Prisma.TransactionClient = db(),
): Promise<TokenEffect[]> {
  const groups = new Map(
    (await listTokenGroups(ctx, client)).map((group) => [group.id, group.name]),
  )
  const live = new Map(
    (await groupableTokens(ctx, client)).map((token) => [token.id, token]),
  )
  const find = (token: Named) => {
    const found = live.get(token.id)

    if (!found) {
      throw new PcpError("state", `The token ${token.name} is gone.`)
    }

    return found
  }
  const base = ask.base ? find(ask.base) : null
  const nothing = { gains: [], loses: [], changes: [] }
  const from = (token: TokenListed) =>
    token.groupId ? (groups.get(token.groupId) ?? null) : null
  const effects: TokenEffect[] = []

  if (ask.group.id !== null && groups.get(ask.group.id) !== ask.group.name) {
    throw new PcpError("state", `The group ${ask.group.name} is gone.`)
  }

  if (base) {
    effects.push({
      name: base.name,
      change: "starts",
      from: from(base),
      ...nothing,
    })
  }

  if (ask.add.length > 0) {
    const names = {
      skills: new Map(
        (await listSharedSkills(ctx, client)).map((skill) => [
          skill.id,
          skill.name,
        ]),
      ),
      stores: new Map(
        (await listStores(ctx, client)).map((store) => [store.id, store.name]),
      ),
    }
    const after = await permissionsOf(
      ctx,
      ask.group.id ?? base!.id,
      {
        asGroup: ask.group.id === null,
      },
      client,
    )

    for (const each of ask.add) {
      const token = find(each)

      if (token.groupId !== null && token.groupId === ask.group.id) {
        throw new PcpError("state", `${token.name} is in the group already.`)
      }

      const left = from(token)
      const moved = difference(
        await permissionsOf(ctx, token.id, {}, client),
        after,
        names,
      )

      effects.push({
        name: token.name,
        change: "joins",
        from: left,
        gains: [...moved.gains, KEPT(ask.group.name)],
        loses: [...moved.loses, ...(left ? [KEPT(left)] : [])],
        changes: moved.changes,
      })
    }
  }

  for (const each of ask.remove) {
    const token = find(each)

    if (token.groupId !== ask.group.id) {
      throw new PcpError("state", `${token.name} is not in the group.`)
    }

    effects.push({
      name: token.name,
      change: "leaves",
      from: null,
      ...nothing,
      loses: [KEPT(ask.group.name)],
    })
  }

  return effects
}

// ---- Proposing and making it ------------------------------------------------

export type TokenGroupProposal = {
  group: string
  create_from?: string
  add?: string[]
  remove?: string[]
  note: string
}

/** One of `all` by its name, or words an assistant can act on. */
function byName<T extends Named>(all: T[], name: string, what: string): T {
  const found = all.filter((each) => each.name === name.trim())

  if (found.length === 1) {
    return found[0]!
  }

  throw invalid(
    found.length === 0
      ? `No ${what} is called "${name.trim()}". list_token_groups has the names.`
      : `More than one ${what} is called "${name.trim()}", so its name does not say which. The owner can rename one, or do this on PCP's Assistants page.`,
  )
}

/** A live token of an assistant by the name list_token_groups answers. */
export function tokenByName<T extends Named>(tokens: T[], name: string): T {
  return byName(tokens, name, "token")
}

function checkNote(input: string): string {
  const note = input.trim()

  if (!note || /[\r\n\u2028\u2029]/u.test(note)) {
    throw invalid("Say in note why, in one line the owner reads.")
  }

  if (hiddenCharacter(note)) {
    throw invalid("The note holds a character that does not show on screen.")
  }

  if ([...note].length > MAX_GROUP_CHANGE_NOTE) {
    throw invalid(`Keep the note to ${MAX_GROUP_CHANGE_NOTE} characters.`)
  }

  return note
}

/** A proposal read against the groups now; null when it changes nothing. */
export async function proposeTokenGroupChange(
  ctx: VaultContext,
  input: TokenGroupProposal,
): Promise<TokenGroupChangeAsk | null> {
  const note = checkNote(input.note)
  const groups = await listTokenGroups(ctx)
  const tokens = await groupableTokens(ctx)
  const pick = (names: string[] = []) => [
    ...new Map(
      names.map((name) => {
        const token = byName(tokens, name, "token")
        return [token.id, token] as const
      }),
    ).values(),
  ]
  const creates = input.create_from !== undefined
  const base = creates ? byName(tokens, input.create_from!, "token") : null
  const wanted = pick(input.add).filter((token) => token.id !== base?.id)
  const unwanted = pick(input.remove)
  let group: TokenGroupChangeAsk["group"]

  if (creates) {
    const name = checkGroupName(input.group)

    if (hiddenCharacter(name) || /[\r\n\u2028\u2029]/u.test(name)) {
      throw invalid(
        "The group's name holds a character that does not show on screen.",
      )
    }

    if (groups.some((each) => each.name === name)) {
      throw invalid(
        `There is a group called "${name}" already: leave create_from out to change it, or give the new one another name.`,
      )
    }

    if (unwanted.length > 0) {
      throw invalid(
        "A new group has no tokens to take out: leave remove out with create_from.",
      )
    }

    group = { id: null, name }
  } else {
    if (!groups.some((each) => each.name === input.group.trim())) {
      throw invalid(
        `No group is called "${input.group.trim()}". Pass create_from, the token it starts from, to make it; list_token_groups has the names.`,
      )
    }

    const { id, name } = byName(groups, input.group, "group")
    group = { id, name }
  }

  if (wanted.some((token) => unwanted.includes(token))) {
    throw invalid("A token is either added or taken out, not both.")
  }

  const named = ({ id, name }: Named): Named => ({ id, name })
  const ask = {
    group,
    base: base ? named(base) : null,
    add: wanted
      .filter((token) => group.id === null || token.groupId !== group.id)
      .map(named),
    remove: unwanted.filter((token) => token.groupId === group.id).map(named),
  }

  if (!ask.base && ask.add.length + ask.remove.length === 0) {
    return null
  }

  return { ...ask, note, effects: await effectsOf(ctx, ask) }
}

const quoted = (tokens: Named[]) =>
  tokens.map((token) => `"${token.name}"`).join(", ")

/** Whether the change would still do what was shown. */
async function stillSo(
  ctx: VaultContext,
  ask: TokenGroupChangeAsk,
  client: Prisma.TransactionClient = db(),
): Promise<boolean> {
  if (
    ask.group.id === null &&
    (await listTokenGroups(ctx, client)).some(
      (each) => each.name === ask.group.name,
    )
  ) {
    return false
  }

  try {
    return (
      JSON.stringify(await effectsOf(ctx, ask, client)) ===
      JSON.stringify(ask.effects)
    )
  } catch (error) {
    if (isPcpError(error)) return false
    throw error
  }
}

/** One token's part in a line, for what reads lines (the AI agent). */
function effectLines(effect: TokenEffect): string[] {
  const part = (what: string, lines: string[]) =>
    lines.map((line) => `${effect.name} ${what}: ${line}`)

  return [
    ...(effect.from ? [`${effect.name} leaves the group ${effect.from}`] : []),
    ...part("gains", effect.gains),
    ...part("loses", effect.loses),
    ...part("changes", effect.changes),
    ...(effect.change === "joins" &&
    effect.gains.length + effect.loses.length + effect.changes.length === 0
      ? [`${effect.name} keeps the same permissions`]
      : []),
  ]
}

/**
 * What the owner reads, and in `lines` without `ownerOnly` the assistant:
 * who joins and leaves, never what any of them may do.
 */
export async function describeTokenGroupAsk(
  ctx: VaultContext,
  ask: TokenGroupChangeAsk,
  pending: boolean,
): Promise<{
  title: string
  lines: string[]
  ownerOnly: string[]
  warning: string | null
  tokenGroup: TokenGroupShown
}> {
  const ownerOnly = ask.effects.flatMap(effectLines)
  const clean = (lines: string[]) =>
    lines.map((line) => visible(line, { oneLine: true }))

  return {
    title: ask.base
      ? `Make the group "${ask.group.name}"?`
      : `Change the group "${ask.group.name}"?`,
    lines: [
      ...(ask.base
        ? [
            `A new group with the permissions "${ask.base.name}" has now, and it as the first in it`,
          ]
        : []),
      ...(ask.add.length > 0 ? [`Added to it: ${quoted(ask.add)}`] : []),
      ...(ask.remove.length > 0
        ? [`Taken out of it: ${quoted(ask.remove)}`]
        : []),
      `Why, in the assistant's words: ${ask.note}`,
      ...ownerOnly,
    ],
    ownerOnly,
    // The same for every proposal: an assistant reads it too.
    warning:
      ask.add.length > 0
        ? "A token that is added gets the group's permissions in place of all its own, blocks included, and what you allowed it for a while ends."
        : null,
    tokenGroup: {
      effects: ask.effects.map((effect) => ({
        ...effect,
        name: visible(effect.name, { oneLine: true }),
        from: effect.from && visible(effect.from, { oneLine: true }),
        gains: clean(effect.gains),
        loses: clean(effect.loses),
        changes: clean(effect.changes),
      })),
      moved: pending && !(await stillSo(ctx, ask)),
    },
  }
}

/** The owner's yes: the change as they were shown it, or nothing. */
export async function applyTokenGroupChange(
  ctx: VaultContext,
  ask: TokenGroupChangeAsk,
): Promise<string> {
  await changeTokenGroup(
    ctx,
    {
      group:
        ask.group.id === null
          ? { name: ask.group.name, baseId: ask.base!.id }
          : { id: ask.group.id },
      add: ask.add.map((token) => token.id),
      remove: ask.remove.map((token) => token.id),
    },
    // In its transaction, on the rows the change is made on.
    async (tx) => {
      if (!(await stillSo(ctx, ask, tx))) {
        throw new PcpError(
          "state",
          "These tokens, the group or what they may do changed since this was asked, so nothing was changed. Read list_token_groups again and propose it anew if it is still wanted.",
        )
      }
    },
  )

  return [
    ask.base
      ? `The owner agreed: the group "${ask.group.name}" is made from "${ask.base.name}".`
      : `The owner agreed: the group "${ask.group.name}" is changed.`,
    ...(ask.add.length > 0 ? [`Added: ${quoted(ask.add)}.`] : []),
    ...(ask.remove.length > 0 ? [`Taken out: ${quoted(ask.remove)}.`] : []),
  ].join(" ")
}
