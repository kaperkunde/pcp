import type { Prisma } from "@/lib/generated/prisma/client"

import type { VaultContext } from "./context"
import { db } from "./db"
import { MAX_MET_SITES } from "./fetch/limits"
import { openRuleKey, ruleKeys } from "./fetch-rule-keys"
import { checkReason } from "./sign-in-changes"

/**
 * The sites assistants met: the web_fetch_rule lines web-fetch.ts decideSite
 * makes the first time a token reaches for a site, which hold no level and
 * only show the owner what was tried. PCP keeps the last MAX_MET_SITES of
 * them for the whole vault and never refuses a site for want of room: the
 * ones used longest ago go, a revoked token's first. The owner clears them
 * on a token's Advanced page, an assistant proposes it (clear_sites).
 *
 * A line that decides anything is never one of these: one with a level, one
 * the owner added, a group's or all tokens', and one at a site all tokens
 * have a line for, where the token's own is what keeps that line (an Allowed
 * one too) from reaching it.
 */

const ALL = "all"
/** How many more than needed go at once, so not every new site clears. */
const SPARE = 100
/** Ids in one statement. */
const CHUNK = 500

type Client = Prisma.TransactionClient

const MET = {
  kind: "site",
  access: null,
  addedBy: "assistant",
  scope: { not: ALL },
  token: { isGroup: false },
} satisfies Prisma.WebFetchRuleWhereInput

export type MetSitesUse = {
  /** Lines clearing would remove: this token's, and every token's. */
  own: number
  all: number
  limit: number
}

async function metSites(ctx: VaultContext, client: Client) {
  const shared = await client.webFetchRule.findMany({
    where: { vaultId: ctx.vaultId, kind: "site", scope: ALL },
    select: { id: true, key: true, sealed: true },
  })
  const decided = new Set(
    shared.flatMap((row) => ruleKeys(ctx, "site", openRuleKey(ctx, row))),
  )
  const rows = await client.webFetchRule.findMany({
    where: { vaultId: ctx.vaultId, ...MET },
    select: {
      id: true,
      key: true,
      tokenId: true,
      createdAt: true,
      lastFetchedAt: true,
      token: { select: { revokedAt: true } },
    },
  })

  return rows.filter((row) => !decided.has(row.key))
}

async function removeRows(ids: string[], client: Client): Promise<number> {
  let removed = 0

  for (let at = 0; at < ids.length; at += CHUNK) {
    const { count } = await client.webFetchRule.deleteMany({
      where: { id: { in: ids.slice(at, at + CHUNK) } },
    })
    removed += count
  }

  return removed
}

/** Room for one more met site: the ones used longest ago go when it is full. */
export async function makeRoomForSite(
  ctx: VaultContext,
  limit = MAX_MET_SITES,
): Promise<void> {
  const count = await db().webFetchRule.count({
    where: { vaultId: ctx.vaultId, ...MET },
  })

  if (count < limit) {
    return
  }

  // In one transaction, so a level the owner sets meanwhile is not removed.
  await db().$transaction(async (tx) => {
    const rows = await metSites(ctx, tx)
    const used = (row: (typeof rows)[number]) =>
      (row.lastFetchedAt ?? row.createdAt).getTime()

    rows.sort(
      (a, b) =>
        Number(!a.token?.revokedAt) - Number(!b.token?.revokedAt) ||
        used(a) - used(b),
    )
    await removeRows(
      rows
        .slice(0, count - limit + 1 + Math.min(SPARE, Math.floor(limit / 10)))
        .map((row) => row.id),
      tx,
    )
  })
}

/** What a token's page shows beside its sites. */
export async function metSitesUse(
  ctx: VaultContext,
  tokenId: string,
): Promise<MetSitesUse> {
  const rows = await metSites(ctx, db())

  return {
    own: rows.filter((row) => row.tokenId === tokenId).length,
    all: rows.length,
    limit: MAX_MET_SITES,
  }
}

/**
 * Clears the met sites of one token (a revoked one too), or of every token
 * with null; with `until`, only the ones there by then. No level changes: a
 * site reached for again is listed again.
 */
export async function clearMetSites(
  ctx: VaultContext,
  tokenId: string | null,
  until?: Date,
): Promise<number> {
  return db().$transaction(async (tx) =>
    removeRows(
      (await metSites(ctx, tx))
        .filter(
          (row) =>
            (tokenId === null || row.tokenId === tokenId) &&
            (!until || row.createdAt <= until),
        )
        .map((row) => row.id),
      tx,
    ),
  )
}

/** What clear_sites asks the owner (a `met_sites_clear` request). */
export type MetSitesAsk = {
  tokens: "own" | "all"
  reason: string
}

/** The request, or null when there is nothing to clear. */
export async function prepareMetSitesClear(
  ctx: VaultContext,
  tokenId: string,
  args: { tokens?: "own" | "all"; reason: string },
): Promise<MetSitesAsk | null> {
  const reason = checkReason(args.reason)
  const tokens = args.tokens ?? "own"

  return (await metSitesUse(ctx, tokenId))[tokens] > 0
    ? { tokens, reason }
    : null
}

/**
 * What the owner reads. How many sites other tokens met is theirs alone
 * (`ownerOnly`), and counted only while the request waits.
 */
export async function describeMetSitesAsk(
  ctx: VaultContext,
  ask: MetSitesAsk,
  row: { tokenId: string; createdAt: Date; status: string },
): Promise<{
  title: string
  lines: string[]
  ownerOnly: string[]
  warning: null
}> {
  const count =
    row.status === "pending"
      ? (await metSites(ctx, db())).filter(
          (site) =>
            (ask.tokens === "all" || site.tokenId === row.tokenId) &&
            site.createdAt <= row.createdAt,
        ).length
      : null
  const counted =
    count === null ? [] : [`Sites it clears: ${count.toLocaleString("en")}`]

  return {
    title:
      ask.tokens === "all"
        ? "Clear the sites every assistant met?"
        : "Clear the sites this assistant met?",
    lines: [
      ...counted,
      "Goes: the lines of sites it reached for and you gave no level, so you no longer see there that it tried them. One it reaches for again is listed again",
      "Stays: every level you set, every site you added, and the lines for groups and all tokens. No assistant may reach more or less than before",
      `Why, in the assistant's words: ${ask.reason}`,
    ],
    ownerOnly: ask.tokens === "all" ? counted : [],
    warning: null,
  }
}

/** The owner's yes: the sites that were there when it was asked. */
export async function applyMetSitesClear(
  ctx: VaultContext,
  ask: MetSitesAsk,
  row: { tokenId: string; createdAt: Date },
): Promise<string> {
  const count = await clearMetSites(
    ctx,
    ask.tokens === "all" ? null : row.tokenId,
    row.createdAt,
  )

  return ask.tokens === "all"
    ? "Cleared the sites without a level, for every token. No level changed."
    : `Cleared ${count.toLocaleString("en")} ${count === 1 ? "site" : "sites"} without a level. No level changed.`
}
