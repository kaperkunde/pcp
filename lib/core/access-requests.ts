import type { Prisma } from "@/lib/generated/prisma/client"

import { AGENT_MAX_TOOL_RULES } from "./agent/limits"
import {
  cleanInstructions,
  listToolRules,
  writeToolRule,
} from "./agent/tool-rules"
import { requireLiveToken } from "./api-tokens"
import {
  TOOL_ACCESS_LABELS,
  TOOL_LEVEL_LABELS,
  TOOL_ACCESS_LEVELS,
  TOOL_TIER_LABELS,
  accessOf,
  defaultToolAccess,
  type ToolAccess,
  type ToolTier,
} from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { openServers, SERVER_META_SELECT } from "./server-meta"
import { invalid } from "./errors"
import { levelNameKeys, openLevelName, sealedLevelName } from "./level-names"
import {
  isToolTier,
  loadToolTiers,
  readOwnToolTiers,
  setOwnToolTier,
  setToolTier,
  type TierInfo,
} from "./tool-tiers"
import { tokenIsLive, visible } from "./permission-rules"
import {
  accessKey,
  listTokenToolAccess,
  parseToolAccess,
  type TokenServerAccess,
} from "./tool-access"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"

/**
 * An assistant's proposal for its own token's tool levels, or for those of
 * the owner's phone (`phone`), (propose_tool_access). It can name many tools at once, by name or by
 * pattern, across servers, which is what makes a large catalogue manageable;
 * but it only ever proposes. The proposal is a permission request of kind
 * "access" (lib/core/permissions.ts) whose page fills the levels in, marks
 * what would change, and writes nothing until the owner saves there. No
 * prompt in the client and no panel button can save it, so an assistant
 * cannot raise its own access by answering for the owner.
 *
 * A change may also propose a tool's tier (tool-tiers.ts: Read, Write,
 * Destructive, or back to its default), for many tools at once. The page
 * shows it beside the level, and the owner's save writes the tier they
 * left there: on the tool's definition, so every server of it takes it.
 * PCP's own tools are named on the server "pcp" (when no server has that
 * short name) and keep theirs in the vault's setting.
 *
 * A change may also propose the owner's rule for their AI agent and the
 * tools (#254, agent/tool-rules.ts): whether it reviews their calls
 * (`auto_review`) and instructions for those reviews (#252). Every token's
 * calls of the tool follow one rule, which the page says. The page shows
 * each proposed rule whole beside the rule now, to edit, and the save
 * writes what the owner left, only over the rule as it was when the
 * assistant proposed it (`was`, its basis); the instructions are the
 * assistant's words until then, and the agent reads them only once saved.
 */

/** One change as an assistant asks for it: a level, a tier, or both. */
export type AccessChange = {
  /** The server's short name, or "pcp" for PCP's own tools (tiers only). */
  server: string
  /** Tool names or patterns with `*`; every tool on the server when absent. */
  tools?: string[]
  access?: ToolAccess
  /** A tier, or "default" for the tool's own. */
  tier?: TierChoice
  /** Whether the owner's AI agent reviews the tools' calls (#254). */
  auto_review?: boolean
  /** Instructions for its reviews of them (#252); "" clears them. */
  instructions?: string
}

/** A tool's rule for the owner's AI agent, as it is now (#254). */
export type RuleNow = { review: boolean; instructions: string }

/** No rule: reviewed, no instructions. */
export const NO_RULE: RuleNow = { review: true, instructions: "" }

/**
 * One tool's proposed rule for the owner's AI agent, resolved: only what
 * would change, with the rule as it was when proposed.
 */
export type AccessRule = {
  serverId: string
  tool: string
  review?: boolean
  instructions?: string
  /** The rule when proposed: a save writes only over this. */
  was: RuleNow
}

/** A tier as proposed or chosen: one of the three, or the tool's own. */
export type TierChoice = ToolTier | "default"

/** One tool's tier, resolved: serverId null is one of PCP's own tools. */
export type AccessTier = {
  serverId: string | null
  tool: string
  tier: TierChoice
}

/** The server name an assistant gives PCP's own tools in a proposal. */
export const OWN_TOOLS_SERVER = "pcp"

/** One tool's level, resolved against the catalogue. */
export type AccessLevel = {
  serverId: string
  tool: string
  access: ToolAccess
}

export type AccessAsk = {
  kind: "access"
  /** tiers, rules: absent from a proposal made before them. */
  input: {
    levels: AccessLevel[]
    tiers?: AccessTier[]
    rules?: AccessRule[]
    /** The owner's phone the levels are for; else the asking token's own. */
    phone?: AccessPhone
  }
}

/** The owner's phone a proposal is about, with its name when proposed. */
export type AccessPhone = { tokenId: string; name: string }

/** The token whose levels a proposal is about. */
export const accessTokenOf = (
  input: AccessAsk["input"],
  askingId: string,
): string => input.phone?.tokenId ?? askingId

/** What the resolver reads of a server: the gateway's view of it. */
export type AccessServer = {
  id: string
  slug: string
  tools: Array<{
    name: string
    access: ToolAccess
    /** Its effective tier and the owner's choice, for a tier proposal. */
    tier?: ToolTier
    tierOverride?: ToolTier | null
  }>
}

/** PCP's own tools a token has, with their tiers, for a tier proposal. */
export type AccessOwnTool = {
  name: string
  tier: ToolTier
  override: ToolTier | null
}

export const MAX_ACCESS_CHANGES = 100
export const MAX_ACCESS_PATTERNS = 500
/** The most levels one save may write. */
export const MAX_ACCESS_LEVELS = 20_000

/**
 * A glob where `*` stands for any run of characters, matched in linear time.
 * Not a RegExp: a pattern of many stars backtracks exponentially there, and
 * any token may send one, which would hold the whole process up.
 */
export function matcher(pattern: string): (name: string) => boolean {
  if (!pattern.includes("*")) {
    return (name) => name === pattern
  }

  const parts = pattern.split("*")
  const prefix = parts[0]
  const suffix = parts[parts.length - 1]
  const middle = parts.slice(1, -1).filter((part) => part !== "")

  return (name) => {
    if (
      name.length < prefix.length + suffix.length ||
      !name.startsWith(prefix) ||
      !name.endsWith(suffix)
    ) {
      return false
    }

    // Each middle part as early as it fits leaves the most room for the rest.
    const end = name.length - suffix.length
    let at = prefix.length

    for (const part of middle) {
      const found = name.indexOf(part, at)

      if (found === -1 || found + part.length > end) {
        return false
      }

      at = found + part.length
    }

    return true
  }
}

/**
 * Turns an assistant's changes into one level per tool, leaving out the
 * tools that already have the level asked for. Later changes win, so a whole
 * server can be set first and its exceptions after. Blocked tools are hidden
 * from the assistant, so it cannot name them and no pattern reaches them:
 * unblocking one is the owner's to do on the page.
 */
export function resolveAccessChanges(
  servers: AccessServer[],
  changes: AccessChange[],
): AccessLevel[] {
  return resolveAccessProposal(servers, changes).levels
}

/** Whether a proposed tier would change what applies to a tool now. */
function tierChanges(
  choice: TierChoice,
  now: { tier?: ToolTier; override?: ToolTier | null },
): boolean {
  return choice === "default"
    ? (now.override ?? null) !== null
    : now.tier !== choice ||
        ((now.override ?? null) !== null && now.override !== choice)
}

function readTierChoice(value: unknown): TierChoice {
  if (value === "default" || isToolTier(value)) {
    return value
  }

  throw invalid(
    `"${String(value)}" is not a tier. Use read, write, destructive, or default for the tool's own.`,
  )
}

/**
 * Turns an assistant's changes into one level and one tier per tool,
 * leaving out what is already so. Later changes win, so a whole server can
 * be set first and its exceptions after. Blocked tools are hidden from the
 * assistant, so it cannot name them and no pattern reaches them:
 * unblocking one is the owner's to do on the page. PCP's own tools
 * (`ownTools`, server "pcp") take a tier only.
 */
export function resolveAccessProposal(
  servers: AccessServer[],
  changes: AccessChange[],
  ownTools: AccessOwnTool[] = [],
  /** The rules for the owner's AI agent now, by accessKey (#254). */
  rulesNow: Map<string, RuleNow> = new Map(),
): { levels: AccessLevel[]; tiers: AccessTier[]; rules: AccessRule[] } {
  if (changes.length === 0) {
    throw invalid("Name at least one change.")
  }

  if (changes.length > MAX_ACCESS_CHANGES) {
    throw invalid(
      `At most ${MAX_ACCESS_CHANGES} changes at once; use patterns such as "list_*" to cover more tools with one.`,
    )
  }

  const bySlug = new Map(servers.map((server) => [server.slug, server]))
  const wanted = new Map<string, AccessLevel>()
  const wantedTiers = new Map<string, AccessTier>()
  const wantedRules = new Map<
    string,
    { serverId: string; tool: string; review?: boolean; instructions?: string }
  >()
  // PCP's own tools, as a server called pcp, unless one has that name.
  const own: AccessServer | null =
    ownTools.length > 0 && !bySlug.has(OWN_TOOLS_SERVER)
      ? {
          id: "",
          slug: OWN_TOOLS_SERVER,
          tools: ownTools.map((tool) => ({
            name: tool.name,
            access: "allowed",
            tier: tool.tier,
            tierOverride: tool.override,
          })),
        }
      : null

  for (const change of changes) {
    const review =
      typeof change.auto_review === "boolean" ? change.auto_review : null
    const instructions =
      typeof change.instructions === "string"
        ? cleanInstructions(change.instructions)
        : null

    if (
      change.access === undefined &&
      change.tier === undefined &&
      review === null &&
      instructions === null
    ) {
      throw invalid(
        `Give each change an access level, a tier, auto_review or instructions (the change for ${change.server} has none).`,
      )
    }

    const access =
      change.access === undefined ? null : parseToolAccess(change.access)
    const tier = change.tier === undefined ? null : readTierChoice(change.tier)
    const isOwn = own !== null && change.server === OWN_TOOLS_SERVER
    const server = isOwn ? own : bySlug.get(change.server)

    if (!server) {
      throw invalid(
        `No server called ${change.server}. Servers: ${[...bySlug.keys(), ...(own ? [`${OWN_TOOLS_SERVER} (PCP's own tools, tiers only)`] : [])].join(", ") || "(none)"}.`,
      )
    }

    if (
      isOwn &&
      (access !== null || review !== null || instructions !== null)
    ) {
      throw invalid(
        "PCP's own tools (server pcp) take a tier only: you call them directly, and the owner decides which a token has.",
      )
    }

    const visible = server.tools.filter((tool) => tool.access !== "blocked")
    const patterns = change.tools

    if (patterns && patterns.length > MAX_ACCESS_PATTERNS) {
      throw invalid(
        `At most ${MAX_ACCESS_PATTERNS} tool names in one change; use patterns such as "list_*".`,
      )
    }

    let chosen = visible

    if (patterns && patterns.length > 0) {
      const tests = patterns.map((pattern) => ({
        pattern,
        test: matcher(pattern),
      }))
      const unmatched = tests.filter(
        ({ test }) => !visible.some((tool) => test(tool.name)),
      )

      if (unmatched.length > 0) {
        throw invalid(
          `${server.slug} has no tool matching ${unmatched
            .slice(0, 5)
            .map(({ pattern }) => `"${pattern}"`)
            .join(
              ", ",
            )}${unmatched.length > 5 ? ` and ${unmatched.length - 5} more` : ""}. Use search to find the right names.`,
        )
      }

      chosen = visible.filter((tool) =>
        tests.some(({ test }) => test(tool.name)),
      )
    }

    for (const tool of chosen) {
      if (access !== null) {
        wanted.set(accessKey(server.id, tool.name), {
          serverId: server.id,
          tool: tool.name,
          access,
        })
      }

      if (tier !== null) {
        wantedTiers.set(accessKey(server.id, tool.name), {
          serverId: isOwn ? null : server.id,
          tool: tool.name,
          tier,
        })
      }

      if (review !== null || instructions !== null) {
        const key = accessKey(server.id, tool.name)
        wantedRules.set(key, {
          ...(wantedRules.get(key) ?? {
            serverId: server.id,
            tool: tool.name,
          }),
          ...(review !== null ? { review } : {}),
          ...(instructions !== null ? { instructions } : {}),
        })
      }
    }
  }

  const rules = [...wantedRules.entries()]
    .flatMap(([key, entry]): AccessRule[] => {
      const was = rulesNow.get(key) ?? NO_RULE
      const review =
        entry.review !== undefined && entry.review !== was.review
          ? { review: entry.review }
          : {}
      // Proposed instructions are kept even when they match the owner's:
      // what the owner wrote is not the assistant's to test for.
      const instructions =
        entry.instructions !== undefined
          ? { instructions: entry.instructions }
          : {}

      return "review" in review || "instructions" in instructions
        ? [
            {
              serverId: entry.serverId,
              tool: entry.tool,
              ...review,
              ...instructions,
              was,
            },
          ]
        : []
    })
    .sort((a, b) => {
      const ka = accessKey(a.serverId, a.tool)
      const kb = accessKey(b.serverId, b.tool)
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })

  if (rules.length > AGENT_MAX_TOOL_RULES) {
    throw invalid(
      `At most ${AGENT_MAX_TOOL_RULES} tools' reviews at once; propose fewer.`,
    )
  }

  const tierNow = new Map(
    [...servers, ...(own ? [own] : [])].flatMap((server) =>
      server.tools.map(
        (tool) =>
          [
            accessKey(server.id, tool.name),
            { tier: tool.tier, override: tool.tierOverride },
          ] as const,
      ),
    ),
  )
  const tiers = [...wantedTiers.entries()]
    .filter(([key, entry]) => tierChanges(entry.tier, tierNow.get(key) ?? {}))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry)

  const current = new Map(
    servers.flatMap((server) =>
      server.tools.map(
        (tool) => [accessKey(server.id, tool.name), tool.access] as const,
      ),
    ),
  )

  const levels = [...wanted.entries()]
    .filter(([key, level]) => current.get(key) !== level.access)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, level]) => level)

  return { levels, tiers, rules }
}

/** The owner's phones that are signed in. */
async function livePhones(ctx: VaultContext): Promise<AccessPhone[]> {
  const rows = await db().apiToken.findMany({
    where: { vaultId: ctx.vaultId, voiceDevice: true, revokedAt: null },
    select: { ...TOKEN_NAME_SELECT, revokedAt: true, expiresAt: true },
    orderBy: { createdAt: "asc" },
  })

  return rows
    .filter((row) => tokenIsLive(row))
    .map((row) => ({ tokenId: row.id, name: tokenName(ctx, row) }))
}

/** Whether the phone of a proposal is still signed in. */
export async function phoneIsLive(
  ctx: VaultContext,
  phone: AccessPhone,
): Promise<boolean> {
  return (await livePhones(ctx)).some((each) => each.tokenId === phone.tokenId)
}

/**
 * The same proposal for the owner's phone, by its name ("" for the only
 * one). An assistant may not reach what the phone does, and is told nothing
 * more of it: it names each tool exactly, never by a pattern, and hears only
 * whether that would change. Levels only, since a tier and the AI agent's
 * rules are every token's. A tool blocked on the phone reads as not there,
 * as one of its own would.
 */
export async function resolvePhoneProposal(
  ctx: VaultContext,
  name: string,
  changes: AccessChange[],
): Promise<{ levels: AccessLevel[]; phone: AccessPhone }> {
  const phones = await livePhones(ctx)
  const wanted = name.trim()
  const named = wanted
    ? phones.filter((phone) => phone.name === wanted)
    : phones

  if (named.length !== 1) {
    throw invalid(
      phones.length === 0
        ? "The owner has no phone signed in to PCP."
        : named.length > 1 && wanted
          ? `More than one of the owner's phones is called "${wanted}", so its name does not say which. The owner can rename one on PCP's Assistants page.`
          : `Name one of the owner's phones: ${phones.map((phone) => `"${phone.name}"`).join(", ")}.`,
    )
  }

  for (const change of changes) {
    if (
      change.tier !== undefined ||
      change.auto_review !== undefined ||
      change.instructions !== undefined
    ) {
      throw invalid(
        "For the owner's phone, propose levels only (access): a tier, auto_review and instructions are every token's, so propose them without phone.",
      )
    }

    if (!change.tools?.length || change.tools.some((t) => t.includes("*"))) {
      throw invalid(
        "For the owner's phone, name each tool exactly in tools, with no pattern.",
      )
    }
  }

  const phone = named[0]!
  const servers = (await listTokenToolAccess(ctx, phone.tokenId))
    .filter((server) => server.enabled)
    .map((server) => ({
      id: server.id,
      slug: server.slug,
      tools: server.tools.map((tool) => ({
        name: tool.name,
        access: accessOf(tool.access),
      })),
    }))
  const slugs = new Set(servers.map((server) => server.slug))
  const missing = changes.find((change) => !slugs.has(change.server))

  if (missing) {
    // The phone's servers are not listed: this token may not reach them.
    throw invalid(
      `The phone reaches no server with the short name ${missing.server}. Ask the owner for it: it is on the server's page in PCP.`,
    )
  }

  return { levels: resolveAccessProposal(servers, changes).levels, phone }
}

/** "2 off, 1 on, 3 with new instructions". */
export function countRules(rules: AccessRule[]): string {
  const off = rules.filter((rule) => rule.review === false).length
  const on = rules.filter((rule) => rule.review === true).length
  const written = rules.filter((rule) => rule.instructions).length
  const cleared = rules.filter((rule) => rule.instructions === "").length

  return [
    ...(off > 0 ? [`${off} off`] : []),
    ...(on > 0 ? [`${on} on`] : []),
    ...(written > 0 ? [`${written} with new instructions`] : []),
    ...(cleared > 0 ? [`${cleared} with instructions cleared`] : []),
  ].join(", ")
}

/** A tier choice in words: "Read", or "its default". */
export function tierChoiceLabel(choice: TierChoice): string {
  return choice === "default" ? "its default" : TOOL_TIER_LABELS[choice]
}

/** "2 to Read, 1 to its default". */
export function countByTier(tiers: Array<{ tier: TierChoice }>): string {
  return (["read", "write", "destructive", "default"] as const)
    .flatMap((choice) => {
      const count = tiers.filter((entry) => entry.tier === choice).length
      return count > 0 ? [`${count} to ${tierChoiceLabel(choice)}`] : []
    })
    .join(", ")
}

/** "3 to Allowed, 1 to Blocked", in the order of the levels. */
export function countByLevel(levels: Array<{ access: ToolAccess }>): string {
  return TOOL_ACCESS_LEVELS.flatMap((access) => {
    const count = levels.filter((level) => level.access === access).length
    return count > 0 ? [`${count} to ${TOOL_ACCESS_LABELS[access]}`] : []
  }).join(", ")
}

function tools(count: number): string {
  return `${count} tool${count === 1 ? "" : "s"}`
}

const MAX_SERVER_LINES = 20
/** How many tool names the assistant is told a proposal would change. */
export const MAX_LISTED_TOOLS = 500

/**
 * What the assistant reads of its own proposal: each tool that would change,
 * by server and level, so it can check its patterns caught what it meant.
 */
export function listAccessLevels(
  levels: AccessLevel[],
  servers: Array<{ id: string; slug: string }>,
  tiers: AccessTier[] = [],
  rules: AccessRule[] = [],
): string {
  const slugs = new Map(servers.map((server) => [server.id, server.slug]))
  const groups = new Map<string, { label: string; names: string[] }>()
  let listed = 0

  for (const level of levels) {
    if (listed === MAX_LISTED_TOOLS) {
      break
    }

    const key = `${level.serverId}\n${level.access}`
    const group = groups.get(key) ?? {
      label: `${slugs.get(level.serverId) ?? "A server that was removed"}, to ${TOOL_ACCESS_LABELS[level.access]}`,
      names: [],
    }

    group.names.push(level.tool)
    groups.set(key, group)
    listed++
  }

  const tierGroups = new Map<string, { label: string; names: string[] }>()
  let tiersListed = 0

  for (const entry of tiers) {
    if (tiersListed === MAX_LISTED_TOOLS) {
      break
    }

    const key = `${entry.serverId ?? ""}\n${entry.tier}`
    const slug =
      entry.serverId === null
        ? OWN_TOOLS_SERVER
        : (slugs.get(entry.serverId) ?? "A server that was removed")
    const group = tierGroups.get(key) ?? {
      label: `${slug}, to ${tierChoiceLabel(entry.tier)}`,
      names: [],
    }

    group.names.push(entry.tool)
    tierGroups.set(key, group)
    tiersListed++
  }

  return [
    ...(levels.length > 0
      ? [
          "Tools that would change (those already at the level you asked for are left out):",
          ...[...groups.values()].map(
            (group) => `- ${group.label}: ${group.names.join(", ")}`,
          ),
          ...(levels.length > listed
            ? [
                `- and ${levels.length - listed} more, shown to the owner on the page`,
              ]
            : []),
        ]
      : []),
    ...(tiers.length > 0
      ? [
          "Tiers that would change (those already at the tier you asked for are left out):",
          ...[...tierGroups.values()].map(
            (group) => `- ${group.label}: ${group.names.join(", ")}`,
          ),
          ...(tiers.length > tiersListed
            ? [
                `- and ${tiers.length - tiersListed} more, shown to the owner on the page`,
              ]
            : []),
        ]
      : []),
    ...(rules.length > 0
      ? [
          "The owner's AI agent's reviews of these tools' calls, for every token:",
          ...rules
            .slice(0, MAX_LISTED_TOOLS)
            .map(
              (rule) =>
                `- ${slugs.get(rule.serverId) ?? "A server that was removed"}/${rule.tool}: ${[
                  ...(rule.review === undefined
                    ? []
                    : [`auto-review ${rule.review ? "on" : "off"}`]),
                  ...(rule.instructions === undefined
                    ? []
                    : [
                        rule.instructions
                          ? `instructions (${rule.instructions.length} characters)`
                          : "instructions cleared",
                      ]),
                ].join(", ")}`,
            ),
          ...(rules.length > MAX_LISTED_TOOLS
            ? [
                `- and ${rules.length - MAX_LISTED_TOOLS} more, shown to the owner on the page`,
              ]
            : []),
        ]
      : []),
  ].join("\n")
}

/** What the owner and the assistant read about a proposal. */
export function describeAccessAsk(
  levels: AccessLevel[],
  servers: Array<{ id: string; name: string; slug: string }>,
  tiers: AccessTier[] = [],
  rules: AccessRule[] = [],
  phone: { name: string; live: boolean } | null = null,
): { title: string; lines: string[]; warning: string | null } {
  const byId = new Map(servers.map((server) => [server.id, server]))
  const perServer = new Map<string, AccessLevel[]>()

  for (const level of levels) {
    perServer.set(level.serverId, [
      ...(perServer.get(level.serverId) ?? []),
      level,
    ])
  }

  const serverLines = [...perServer.entries()].map(([id, group]) => {
    const server = byId.get(id)
    const label = server
      ? `${server.name} (${server.slug})`
      : "A server that was removed"
    return `${label}: ${countByLevel(group)}`
  })
  const allowed = levels.filter((level) => level.access === "allowed").length

  return {
    title: phone
      ? "Change which tools your phone may run?"
      : levels.length > 0
        ? "Change which tools an assistant may run?"
        : tiers.length > 0
          ? "Change what tools are said to do?"
          : "Change how your AI agent reviews tools?",
    lines: [
      ...(phone
        ? [
            `For your phone "${phone.name}", not for the assistant that asks this`,
          ]
        : []),
      ...(levels.length > 0
        ? [`${tools(levels.length)} would change: ${countByLevel(levels)}`]
        : []),
      ...(tiers.length > 0
        ? [
            `${tools(tiers.length)} would get another tier: ${countByTier(tiers)}. A tier is every token's, and every server of the same definition's.`,
          ]
        : []),
      ...(rules.length > 0
        ? [
            `Your AI agent's reviews of ${tools(rules.length)} would change, for every token's calls: ${countRules(rules)}. Read any instructions in full before you save: an assistant wrote them.`,
          ]
        : []),
      ...serverLines.slice(0, MAX_SERVER_LINES),
      ...(serverLines.length > MAX_SERVER_LINES
        ? [`And ${serverLines.length - MAX_SERVER_LINES} more servers`]
        : []),
      "Nothing changes until you review the levels in PCP and save them.",
    ],
    warning:
      phone && !phone.live
        ? "That phone is no longer signed in, so this would change nothing: answer Not now."
        : allowed > 0
          ? `Allowed tools run without asking you. This would allow ${tools(allowed)}; check them before you save.`
          : null,
  }
}

/**
 * The owner's levels as the review page sends them, checked against the
 * tools the token reaches now. Throws on anything else.
 */
export async function checkAccessLevels(
  ctx: VaultContext,
  tokenId: string,
  levels: unknown,
): Promise<AccessLevel[]> {
  if (!Array.isArray(levels)) {
    throw invalid("Send the levels as a list.")
  }

  if (levels.length > MAX_ACCESS_LEVELS) {
    throw invalid("That is more levels than PCP saves at once.")
  }

  const reachable = new Set(
    (await listTokenToolAccess(ctx, tokenId)).flatMap((server) =>
      server.tools.map((tool) => accessKey(server.id, tool.name)),
    ),
  )
  const checked = new Map<string, AccessLevel>()

  for (const entry of levels as unknown[]) {
    const { serverId, tool, access } = (entry ?? {}) as Record<string, unknown>

    if (typeof serverId !== "string" || typeof tool !== "string") {
      throw invalid("Each level names a server and a tool.")
    }

    const key = accessKey(serverId, tool)

    if (!reachable.has(key)) {
      throw invalid(
        `This token no longer reaches ${tool}. Reload the page to see its tools as they are now.`,
      )
    }

    checked.set(key, {
      serverId,
      tool,
      access: parseToolAccess(String(access)),
    })
  }

  return [...checked.values()]
}

/** The rules for the owner's AI agent now, by accessKey (#254). */
export async function loadRulesNow(
  ctx: VaultContext,
): Promise<Map<string, RuleNow>> {
  return new Map(
    (await listToolRules(ctx)).map((rule) => [
      accessKey(rule.serverId, rule.tool),
      { review: rule.review, instructions: rule.instructions },
    ]),
  )
}

/** A rule the owner saves, as `writeToolRule` takes it. */
export type ChosenRule = {
  serverId: string
  tool: string
  review: boolean
  instructions: string
}

/**
 * The owner's rules for their AI agent as the review page sends them
 * (#254): one per tool the proposal named, at most, each the whole rule
 * the owner left (review and instructions). Refused, before anything is
 * written, for a tool the proposal did not name or the token no longer
 * reaches, and when a tool's rule changed since the assistant proposed
 * it (its `was`): the owner reloads and sees it as it is. Answers only the
 * rules that differ from now.
 */
export async function checkAccessRules(
  ctx: VaultContext,
  tokenId: string,
  rules: unknown,
  proposed: AccessRule[],
): Promise<ChosenRule[]> {
  if (rules === undefined || rules === null) {
    return []
  }

  if (!Array.isArray(rules)) {
    throw invalid("Send your agent's rules as a list.")
  }

  const named = new Map(
    proposed.map((rule) => [accessKey(rule.serverId, rule.tool), rule]),
  )

  if (rules.length > named.size) {
    throw invalid("That is more rules than the proposal named.")
  }

  const reachable = new Set(
    (await listTokenToolAccess(ctx, tokenId)).flatMap((server) =>
      server.tools.map((tool) => accessKey(server.id, tool.name)),
    ),
  )
  const now = await loadRulesNow(ctx)
  const checked = new Map<string, ChosenRule>()

  for (const entry of rules as unknown[]) {
    const { serverId, tool, review, instructions } = (entry ?? {}) as Record<
      string,
      unknown
    >

    if (
      typeof serverId !== "string" ||
      typeof tool !== "string" ||
      typeof review !== "boolean" ||
      typeof instructions !== "string"
    ) {
      throw invalid(
        "Each rule names a server and a tool, whether your agent reviews it, and its instructions.",
      )
    }

    const key = accessKey(serverId, tool)
    const asked = named.get(key)

    if (!asked) {
      throw invalid(`The proposal did not name ${tool}'s reviews.`)
    }

    if (!reachable.has(key)) {
      throw invalid(
        `This token no longer reaches ${tool}. Reload the page to see its tools as they are now.`,
      )
    }

    const current = now.get(key) ?? NO_RULE

    if (
      current.review !== asked.was.review ||
      current.instructions !== asked.was.instructions
    ) {
      throw invalid(
        `Your agent's rule for ${tool} changed since this was proposed. Reload the page to see it as it is now.`,
      )
    }

    const chosen = {
      serverId,
      tool,
      review,
      instructions: cleanInstructions(instructions),
    }

    if (
      chosen.review !== current.review ||
      chosen.instructions !== current.instructions
    ) {
      checked.set(key, chosen)
    }
  }

  return [...checked.values()]
}

/**
 * Writes all the owner saved of a proposal in one transaction: a write that
 * is refused leaves none of it saved.
 */
export async function writeSavedAccess(
  ctx: VaultContext,
  tokenId: string,
  saved: { levels: AccessLevel[]; tiers: AccessTier[]; rules: ChosenRule[] },
): Promise<void> {
  await db().$transaction(
    async (tx) => {
      await writeAccessLevels(ctx, tokenId, saved.levels, tx)
      await writeAccessTiers(ctx, saved.tiers, tx)
      await writeAccessRules(ctx, saved.rules, tx)
    },
    // A proposal can name every tool of a large catalogue.
    { timeout: 60_000 },
  )
}

/** Writes the owner's rules for their AI agent (#254). */
async function writeAccessRules(
  ctx: VaultContext,
  rules: ChosenRule[],
  tx: Prisma.TransactionClient,
): Promise<void> {
  for (const rule of rules) {
    await writeToolRule(
      ctx,
      rule.serverId,
      rule.tool,
      { review: rule.review, instructions: rule.instructions },
      tx,
    )
  }
}

/** What the assistant hears of the rules the owner saved (#254). */
export function ruleSentences(
  proposed: AccessRule[],
  saved: ChosenRule[],
): string[] {
  if (proposed.length === 0 && saved.length === 0) {
    return []
  }

  const savedByKey = new Map(
    saved.map((rule) => [accessKey(rule.serverId, rule.tool), rule]),
  )
  const notTaken = proposed.filter((rule) => {
    const kept = savedByKey.get(accessKey(rule.serverId, rule.tool))
    return (
      !kept ||
      (rule.review !== undefined && kept.review !== rule.review) ||
      (rule.instructions !== undefined &&
        kept.instructions !== rule.instructions)
    )
  }).length

  return [
    saved.length === 0
      ? "They changed no tool's reviews by their AI agent."
      : `They changed how their AI agent reviews ${tools(saved.length)}.`,
    ...(notTaken > 0
      ? [
          `They did not take ${notTaken} of the ${proposed.length} you proposed as you proposed it.`,
        ]
      : []),
  ]
}

/** The PCP tools a token has, by name, as the page and its save know them. */
export type OwnToolNames = () => Promise<string[]>

/**
 * The owner's tiers as the review page sends them, checked against the
 * tools the token reaches now (and PCP's own tools, by `ownNames`). Throws
 * on anything else.
 */
export async function checkAccessTiers(
  ctx: VaultContext,
  tokenId: string,
  tiers: unknown,
  ownNames: OwnToolNames = async () => [],
): Promise<AccessTier[]> {
  if (tiers === undefined || tiers === null) {
    return []
  }

  if (!Array.isArray(tiers)) {
    throw invalid("Send the tiers as a list.")
  }

  if (tiers.length > MAX_ACCESS_LEVELS) {
    throw invalid("That is more tiers than PCP saves at once.")
  }

  const reachable = new Set(
    (await listTokenToolAccess(ctx, tokenId)).flatMap((server) =>
      server.tools.map((tool) => accessKey(server.id, tool.name)),
    ),
  )
  const own = new Set(
    tiers.some((entry) => (entry as { serverId?: unknown })?.serverId === null)
      ? await ownNames()
      : [],
  )
  const checked = new Map<string, AccessTier>()

  for (const entry of tiers as unknown[]) {
    const { serverId, tool, tier } = (entry ?? {}) as Record<string, unknown>

    if (
      (typeof serverId !== "string" && serverId !== null) ||
      typeof tool !== "string"
    ) {
      throw invalid("Each tier names a server and a tool.")
    }

    if (
      serverId === null
        ? !own.has(tool)
        : !reachable.has(accessKey(serverId, tool))
    ) {
      throw invalid(
        `This token no longer reaches ${tool}. Reload the page to see its tools as they are now.`,
      )
    }

    checked.set(accessKey(serverId ?? "", tool), {
      serverId,
      tool,
      tier: readTierChoice(tier),
    })
  }

  return [...checked.values()]
}

/**
 * Writes the owner's tiers: a server's tool on its definition (every server
 * of it), PCP's own in the vault's setting.
 */
export async function writeAccessTiers(
  ctx: VaultContext,
  tiers: AccessTier[],
  tx?: Prisma.TransactionClient,
): Promise<void> {
  for (const entry of tiers) {
    const tier = entry.tier === "default" ? null : entry.tier

    if (entry.serverId === null) {
      await setOwnToolTier(ctx, entry.tool, tier, tx)
    } else {
      await setToolTier(ctx, entry.serverId, entry.tool, tier, tx)
    }
  }
}

/** Writes levels for one token in one transaction (`tx`, or its own). */
export async function writeAccessLevels(
  ctx: VaultContext,
  tokenId: string,
  levels: AccessLevel[],
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const { groupId, voiceDevice } = await requireLiveToken(ctx, tokenId, tx)

  const byServer = new Map<string, string[]>()

  for (const level of levels) {
    byServer.set(level.serverId, [
      ...(byServer.get(level.serverId) ?? []),
      level.tool,
    ])
  }

  // Ask is stored only where it overrides a level for all tokens or the one
  // the tool starts at; anywhere else but in a group it is the absence of a
  // row (lib/core/tool-access.ts).
  const overridden = new Set(
    (
      await (tx ?? db()).vaultToolAccess.findMany({
        where: {
          vaultId: ctx.vaultId,
          serverId: { in: [...byServer.keys()] },
        },
        select: { serverId: true, toolName: true, sealed: true },
      })
    ).map((row) =>
      accessKey(
        row.serverId,
        openLevelName(ctx, "vault_tool_access", row.serverId, {
          key: row.toolName,
          sealed: row.sealed,
        }),
      ),
    ),
  )
  const stored = levels.filter(
    (level) =>
      level.access !== "ask" ||
      groupId !== null ||
      defaultToolAccess(level.tool, voiceDevice) !== "ask" ||
      overridden.has(accessKey(level.serverId, level.tool)),
  )

  const write = async (tx: Prisma.TransactionClient) => {
    for (const [serverId, names] of byServer) {
      await tx.apiTokenToolAccess.deleteMany({
        where: {
          tokenId,
          serverId,
          toolName: {
            in: names.flatMap((name) => levelNameKeys(ctx, serverId, name)),
          },
        },
      })
    }

    if (stored.length > 0) {
      await tx.apiTokenToolAccess.createMany({
        data: stored.map((level) => {
          const { key, sealed } = sealedLevelName(
            ctx,
            "api_token_tool_access",
            `${tokenId}:${level.serverId}`,
            level.serverId,
            level.tool,
          )
          return {
            tokenId,
            serverId: level.serverId,
            toolName: key,
            sealed,
            access: level.access,
          }
        }),
      })
    }
  }

  await (tx ? write(tx) : db().$transaction(write))
}

/** What the assistant is told once the owner saved. */
export function describeSavedAccess(
  proposed: AccessLevel[],
  saved: AccessLevel[],
  proposedTiers: AccessTier[] = [],
  savedTiers: AccessTier[] = [],
  proposedRules: AccessRule[] = [],
  savedRules: ChosenRule[] = [],
): string {
  const savedByKey = new Map(
    saved.map((level) => [accessKey(level.serverId, level.tool), level.access]),
  )
  const proposedKeys = new Set(
    proposed.map((level) => accessKey(level.serverId, level.tool)),
  )
  const notTaken = proposed.filter(
    (level) =>
      savedByKey.get(accessKey(level.serverId, level.tool)) !== level.access,
  ).length
  const others = saved.filter(
    (level) => !proposedKeys.has(accessKey(level.serverId, level.tool)),
  ).length

  return [
    saved.length === 0
      ? "The owner saved without changing any tool's level."
      : `The owner saved new levels for ${tools(saved.length)}: ${countByLevel(saved)}.`,
    ...(notTaken > 0
      ? [
          `They did not take ${notTaken} of the ${proposed.length} levels you proposed.`,
        ]
      : saved.length > 0
        ? ["Every level you proposed was saved."]
        : []),
    ...(others > 0
      ? [`They also changed ${tools(others)} you did not name.`]
      : []),
    ...tierSentences(proposedTiers, savedTiers),
    ...ruleSentences(proposedRules, savedRules),
  ].join(" ")
}

/** What the assistant hears of the tiers the owner saved. */
function tierSentences(proposed: AccessTier[], saved: AccessTier[]): string[] {
  if (proposed.length === 0 && saved.length === 0) {
    return []
  }

  const key = (entry: AccessTier) => accessKey(entry.serverId ?? "", entry.tool)
  const savedByKey = new Map(saved.map((entry) => [key(entry), entry.tier]))
  const notTaken = proposed.filter(
    (entry) => savedByKey.get(key(entry)) !== entry.tier,
  ).length

  return [
    saved.length === 0
      ? "They changed no tool's tier."
      : `They saved new tiers for ${tools(saved.length)}: ${countByTier(saved)}.`,
    ...(notTaken > 0
      ? [
          `They did not take ${notTaken} of the ${proposed.length} tiers you proposed.`,
        ]
      : []),
  ]
}

/**
 * What the review page shows: every server the token reaches with its tools
 * as they are, and the proposed levels still about tools it reaches.
 */
export async function accessReview(
  ctx: VaultContext,
  tokenId: string,
  proposed: AccessLevel[],
  proposedTiers: AccessTier[] = [],
  ownTools: Array<{ name: string; title: string; derived: ToolTier }> = [],
  proposedRules: AccessRule[] = [],
): Promise<{
  servers: TokenServerAccess[]
  proposed: AccessLevel[]
  /** Proposed levels for tools the token no longer reaches. */
  gone: number
  /** Each tool's tier now, by accessKey(serverId, name). */
  tiers: Record<string, ShownTierNow>
  /** Proposed tiers still about tools the token reaches. */
  proposedTiers: AccessTier[]
  /** PCP's own tools whose tier was proposed, with theirs now. */
  ownTools: Array<{ name: string; title: string } & ShownTierNow>
  /** Per server: the other servers its definition's tiers reach, by name. */
  sharedWith: Record<string, string[]>
  /**
   * Proposed rules for the owner's AI agent still about tools the token
   * reaches, each with the rule now (#254).
   */
  rules: Array<AccessRule & { now: RuleNow }>
}> {
  const servers = await listTokenToolAccess(ctx, tokenId)
  const reachable = new Set(
    servers.flatMap((server) =>
      server.tools.map((tool) => accessKey(server.id, tool.name)),
    ),
  )
  const kept = proposed.filter((level) =>
    reachable.has(accessKey(level.serverId, level.tool)),
  )
  const loaded = await loadToolTiers(ctx, servers)
  const tiers: Record<string, ShownTierNow> = {}

  for (const [key, info] of loaded) {
    tiers[key] = shownNow(info)
  }

  const chosenOwn = await readOwnToolTiers(ctx)
  const proposedOwn = new Set(
    proposedTiers
      .filter((entry) => entry.serverId === null)
      .map((entry) => entry.tool),
  )
  const own = ownTools
    .filter((tool) => proposedOwn.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      title: tool.title,
      tier: chosenOwn[tool.name] ?? tool.derived,
      derived: tool.derived,
      override: chosenOwn[tool.name] ?? null,
    }))
  const ownNames = new Set(own.map((tool) => tool.name))
  const keptTiers = proposedTiers.filter((entry) =>
    entry.serverId === null
      ? ownNames.has(entry.tool)
      : reachable.has(accessKey(entry.serverId, entry.tool)),
  )

  const rulesNow =
    proposedRules.length > 0 ? await loadRulesNow(ctx) : new Map()
  const keptRules = proposedRules
    .filter((rule) => reachable.has(accessKey(rule.serverId, rule.tool)))
    .map((rule) => ({
      ...rule,
      now: rulesNow.get(accessKey(rule.serverId, rule.tool)) ?? NO_RULE,
    }))

  return {
    servers,
    proposed: kept,
    gone:
      proposed.length -
      kept.length +
      (proposedTiers.length - keptTiers.length) +
      (proposedRules.length - keptRules.length),
    rules: keptRules,
    tiers,
    proposedTiers: keptTiers,
    ownTools: own,
    sharedWith: await sharedInstances(
      ctx,
      servers.map((server) => server.id),
    ),
  }
}

/**
 * What the owner's AI agent reads of a proposal (agent/review.ts): each tool
 * by name with its level and tier now and as proposed, and each proposed
 * rule whole, as the page shows them. What would run without asking comes
 * first, so a text too long to give whole loses the least. Names are the
 * servers' own text, so each is written out on one line.
 */
export function describeAccessReview(
  review: Awaited<ReturnType<typeof accessReview>>,
): string {
  const line = (text: string) => visible(text, { oneLine: true })
  const levels = new Map(
    review.proposed.map((entry) => [
      accessKey(entry.serverId, entry.tool),
      entry.access,
    ]),
  )
  const tiers = new Map(
    review.proposedTiers.map((entry) => [
      accessKey(entry.serverId ?? "", entry.tool),
      entry.tier,
    ]),
  )
  const tierText = (now: ShownTierNow | undefined, to?: TierChoice) =>
    [
      `tier ${now ? TOOL_TIER_LABELS[now.tier] : "unknown"}`,
      ...(to
        ? [
            `to ${to === "default" && now ? `its default, ${TOOL_TIER_LABELS[now.derived]}` : tierChoiceLabel(to)}`,
          ]
        : []),
    ].join(" ")
  const changes = [
    ...review.servers.flatMap((server) =>
      server.tools.flatMap((tool) => {
        const key = accessKey(server.id, tool.name)
        const level = levels.get(key)
        const tier = tiers.get(key)

        return level || tier
          ? [
              {
                allowed: level === "allowed",
                text: `- ${line(`${server.slug}/${tool.name}`)}: level ${TOOL_LEVEL_LABELS[tool.access]}${level ? ` to ${TOOL_ACCESS_LABELS[level]}` : ""}; ${tierText(review.tiers[key], tier)}`,
              },
            ]
          : []
      }),
    ),
    ...review.ownTools.map((tool) => ({
      allowed: false,
      text: `- ${OWN_TOOLS_SERVER}/${tool.name}: ${tierText(tool, tiers.get(accessKey("", tool.name)))}`,
    })),
  ]
  const slugs = new Map(
    review.servers.map((server) => [server.id, server.slug]),
  )
  // One change often names many tools: its instructions are given once.
  const rules = new Map<string, string[]>()

  for (const rule of review.rules) {
    const change = [
      `reviews ${rule.now.review ? "on" : "off"}${rule.review === undefined ? "" : ` to ${rule.review ? "on" : "off"}`}`,
      ...(rule.instructions === undefined
        ? []
        : [
            `instructions now ${JSON.stringify(rule.now.instructions)}, proposed ${JSON.stringify(rule.instructions)}`,
          ]),
    ].join("; ")

    rules.set(change, [
      ...(rules.get(change) ?? []),
      line(`${slugs.get(rule.serverId)}/${rule.tool}`),
    ])
  }

  return [
    ...(changes.length > 0
      ? [
          "Each tool that would change, now and as proposed (a tier says what a tool can do: Read only reads, Write changes things, Destructive can change or delete for good):",
          ...changes
            .filter((change) => change.allowed)
            .map((change) => change.text),
          ...changes
            .filter((change) => !change.allowed)
            .map((change) => change.text),
        ]
      : []),
    ...(rules.size > 0
      ? [
          "The AI agent's reviews of these tools' calls, now and as proposed:",
          ...[...rules].map(
            ([change, names]) => `- ${names.join(", ")}: ${change}`,
          ),
        ]
      : []),
    ...(review.gone > 0
      ? [
          `${review.gone} of the proposed changes ${review.gone === 1 ? "is" : "are"} for tools the token no longer reaches, and would do nothing.`,
        ]
      : []),
  ].join("\n")
}

/** A tool's tier now, as the review page shows it. */
export type ShownTierNow = {
  tier: ToolTier
  derived: ToolTier
  override: ToolTier | null
}

function shownNow(info: TierInfo): ShownTierNow {
  return { tier: info.tier, derived: info.derived, override: info.override }
}

/** For each server, the names of the other servers of its definition. */
async function sharedInstances(
  ctx: VaultContext,
  serverIds: string[],
): Promise<Record<string, string[]>> {
  const rows = await db()
    .mcpServer.findMany({
      where: { vaultId: ctx.vaultId, definitionId: { not: null } },
      select: { ...SERVER_META_SELECT, definitionId: true },
    })
    .then((found) => openServers(ctx, found))
  const found: Record<string, string[]> = {}

  for (const id of serverIds) {
    const own = rows.find((row) => row.id === id)
    const others = own
      ? rows
          .filter(
            (row) => row.definitionId === own.definitionId && row.id !== id,
          )
          .map((row) => row.name)
      : []

    if (others.length > 0) {
      found[id] = others
    }
  }

  return found
}
