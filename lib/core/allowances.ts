import { requireToken } from "./api-tokens"
import { endSecretAllowance, listSecretAllowances } from "./browser-secrets"
import { askerCode, isOneSession, type Asker } from "./clients/askers"
import {
  ALLOW_FOR_MINUTES,
  SESSION_ALLOW_MINUTES,
  type AllowForMinutes,
} from "./constants"
import type { VaultContext } from "./context"
import { keyedHash } from "./crypto"
import { db } from "./db"
import { SERVER_META_SELECT, serverName } from "./server-meta"
import { invalid } from "./errors"
import { openText, sealText, type Sealed } from "./sealed"
import { levelNameKeys, openLevelName, sealedLevelName } from "./level-names"
import { accessKey } from "./tool-access"

/**
 * "Allow for" on a permission request: a tool, or a site, that one token may
 * use without asking the owner until a time.
 *
 * An allowance is not a level. It is consulted only where the token's levels
 * come out at "ask" (the gateway's tools, web fetch's and the browser's
 * sites), lifts that to "allowed" until it runs out, and never lifts a block.
 * When it runs out the levels decide again, as they were, so a token's own
 * "ask" over an "allowed" for all tokens is still asked about afterwards.
 *
 * An allowance covers every session of the token. "Allow for this session"
 * is one for a single session, where PCP knows which one asks: a
 * conversation its client names, or the session handle PCP gave it
 * (clients/askers.ts isOneSession). A connection's id (Mcp-Session-Id) is
 * neither and never counts: PCP does not check it, and chats may share one.
 * It ends after SESSION_ALLOW_MINUTES, as nothing says a session is over,
 * and a session that lost its handle is asked about again.
 *
 * Allowances are not exported: like kept results, they are short-lived and
 * bound to the tokens a restore replaces.
 *
 * A secret the browser types has allowances of its own, per secret and site
 * (lib/core/browser-secrets.ts): listed and ended here with the rest, on
 * the token's page, and pruned with them once they run out ("always" ones
 * do not run out).
 */

export type TokenAllowance =
  | {
      kind: "tool"
      serverId: string
      serverName: string
      toolName: string
      /** The one session it is for (its asker); none for every session. */
      session?: string
      /** What that session is called on the owner's screen. */
      sessionCode?: string | null
      until: Date
    }
  | { kind: "site"; host: string; until: Date }
  | {
      kind: "secret"
      secretId: string
      secretName: string
      origin: string
      /** Null: always. */
      until: Date | null
      /** Its next use only. */
      once: boolean
    }

/** The owner's choice of how long, or why not. */
export function parseAllowForMinutes(value: unknown): AllowForMinutes {
  const minutes = typeof value === "string" ? Number(value) : value

  if (!(ALLOW_FOR_MINUTES as readonly unknown[]).includes(minutes)) {
    throw invalid(`Allow for one of: ${ALLOW_FOR_MINUTES.join(", ")} minutes.`)
  }

  return minutes as AllowForMinutes
}

function untilFrom(minutes: AllowForMinutes, now: Date): Date {
  return new Date(now.getTime() + minutes * 60_000)
}

/** Lets one token run one tool without asking, for `minutes` from `now`. */
export async function allowToolFor(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  toolName: string,
  minutes: AllowForMinutes,
  now = new Date(),
): Promise<Date> {
  const until = untilFrom(minutes, now)
  const { key, sealed } = sealedLevelName(
    ctx,
    "api_token_tool_allowance",
    `${tokenId}:${serverId}`,
    serverId,
    toolName,
  )

  await db().$transaction([
    // One from before, in plain text, gives way to the sealed one.
    db().apiTokenToolAllowance.deleteMany({
      where: { tokenId, serverId, toolName, sealed: null },
    }),
    db().apiTokenToolAllowance.upsert({
      where: {
        tokenId_serverId_toolName: { tokenId, serverId, toolName: key },
      },
      create: { tokenId, serverId, toolName: key, sealed, until },
      update: { until },
    }),
  ])

  return until
}

/** The owner of a session allowance's sealed name. */
function sessionOwner(tokenId: string, session: string, serverId: string) {
  return `${tokenId}:${session}:${serverId}`
}

/** Lets one session of a token run one tool without asking, for a while. */
export async function allowToolForSession(
  ctx: VaultContext,
  tokenId: string,
  session: string,
  serverId: string,
  toolName: string,
  now = new Date(),
): Promise<Date> {
  if (!isOneSession(session)) {
    throw invalid("PCP cannot tell which session that is.")
  }

  const until = new Date(now.getTime() + SESSION_ALLOW_MINUTES * 60_000)
  const { key, sealed } = sealedLevelName(
    ctx,
    "api_token_session_allowance",
    sessionOwner(tokenId, session, serverId),
    serverId,
    toolName,
  )

  await db().apiTokenSessionAllowance.upsert({
    where: {
      tokenId_session_serverId_toolName: {
        tokenId,
        session,
        serverId,
        toolName: key,
      },
    },
    create: { tokenId, session, serverId, toolName: key, sealed, until },
    update: { until },
  })

  return until
}

/**
 * A site allowance's host is kept as a keyed hash under the vault's key
 * (the row's key) with the host itself sealed beside it as
 * "api_token_site_allowance:<token id>:<hash>" (#96). A row from before
 * holds the host in plain text and nothing sealed.
 */
function siteAllowanceKey(ctx: VaultContext, host: string): string {
  return keyedHash(ctx.dek, "pcp site allowance", host)
}

function siteAllowanceAad(tokenId: string, key: string): string {
  return `api_token_site_allowance:${tokenId}:${key}`
}

export function sealedSiteAllowance(
  ctx: VaultContext,
  tokenId: string,
  host: string,
): { host: string; sealed: Sealed } {
  const key = siteAllowanceKey(ctx, host)
  return {
    host: key,
    sealed: sealText(ctx.dek, siteAllowanceAad(tokenId, key), host),
  }
}

function openSiteAllowance(
  ctx: VaultContext,
  row: { tokenId: string; host: string; sealed: Uint8Array | null },
): string {
  return openText(
    ctx.dek,
    siteAllowanceAad(row.tokenId, row.host),
    row.sealed,
    row.host,
  )
}

/** The rows a host may be kept as: its hash, or itself from before. */
function siteAllowanceHosts(ctx: VaultContext, host: string): string[] {
  return [siteAllowanceKey(ctx, host), host]
}

/** Lets one token reach one site without asking, for `minutes` from `now`. */
export async function allowSiteFor(
  ctx: VaultContext,
  tokenId: string,
  host: string,
  minutes: AllowForMinutes,
  now = new Date(),
): Promise<Date> {
  const until = untilFrom(minutes, now)
  const row = sealedSiteAllowance(ctx, tokenId, host)

  await db().$transaction([
    // One from before, in plain text, gives way to the sealed one.
    db().apiTokenSiteAllowance.deleteMany({ where: { tokenId, host } }),
    db().apiTokenSiteAllowance.upsert({
      where: { tokenId_host: { tokenId, host: row.host } },
      create: { tokenId, ...row, until },
      update: { until },
    }),
  ])

  return until
}

/**
 * The token's tools allowed for now, keyed by accessKey(), to when: for
 * every session, and for `session` where that is one PCP knows.
 */
export async function loadToolAllowances(
  ctx: VaultContext,
  tokenId: string,
  now = new Date(),
  session: Asker = null,
): Promise<Map<string, number>> {
  const select = { serverId: true, toolName: true, sealed: true, until: true }
  const [rows, own] = await Promise.all([
    db().apiTokenToolAllowance.findMany({
      where: { tokenId, until: { gt: now } },
      select,
    }),
    isOneSession(session)
      ? db().apiTokenSessionAllowance.findMany({
          where: { tokenId, session, until: { gt: now } },
          select: { ...select, session: true },
        })
      : [],
  ])
  const allowed = new Map<string, number>()

  for (const [serverId, name, until] of [
    ...rows.map(
      (row) =>
        [
          row.serverId,
          openAllowanceName(ctx, tokenId, row),
          row.until.getTime(),
        ] as const,
    ),
    ...own.map(
      (row) =>
        [
          row.serverId,
          openSessionAllowanceName(ctx, tokenId, row),
          row.until.getTime(),
        ] as const,
    ),
  ]) {
    const key = accessKey(serverId, name)
    allowed.set(key, Math.max(until, allowed.get(key) ?? 0))
  }

  return allowed
}

function openSessionAllowanceName(
  ctx: VaultContext,
  tokenId: string,
  row: {
    session: string
    serverId: string
    toolName: string
    sealed: Uint8Array
  },
): string {
  return openLevelName(
    ctx,
    "api_token_session_allowance",
    sessionOwner(tokenId, row.session, row.serverId),
    { key: row.toolName, sealed: row.sealed },
  )
}

function openAllowanceName(
  ctx: VaultContext,
  tokenId: string,
  row: { serverId: string; toolName: string; sealed: Uint8Array | null },
): string {
  return openLevelName(
    ctx,
    "api_token_tool_allowance",
    `${tokenId}:${row.serverId}`,
    { key: row.toolName, sealed: row.sealed },
  )
}

/** The token's sites allowed for now, by host, to when. */
export async function loadSiteAllowances(
  ctx: VaultContext,
  tokenId: string,
  now = new Date(),
): Promise<Map<string, number>> {
  const rows = await db().apiTokenSiteAllowance.findMany({
    where: { tokenId, until: { gt: now } },
    select: { tokenId: true, host: true, sealed: true, until: true },
  })

  return new Map(
    rows.map((row) => [openSiteAllowance(ctx, row), row.until.getTime()]),
  )
}

/** Whether an allowance that lasts to `until` (ms) still holds at `now`. */
export function allowanceHolds(
  until: number | undefined,
  now = Date.now(),
): boolean {
  return until !== undefined && until > now
}

/** What a token is allowed for now, soonest to run out first, for its page. */
export async function listTokenAllowances(
  ctx: VaultContext,
  tokenId: string,
  now = new Date(),
): Promise<TokenAllowance[]> {
  await requireToken(ctx, tokenId)

  const [tools, sessions, sites, secrets] = await Promise.all([
    db().apiTokenToolAllowance.findMany({
      where: { tokenId, until: { gt: now } },
      include: { server: { select: SERVER_META_SELECT } },
    }),
    db().apiTokenSessionAllowance.findMany({
      where: { tokenId, until: { gt: now } },
      include: { server: { select: SERVER_META_SELECT } },
    }),
    db().apiTokenSiteAllowance.findMany({
      where: { tokenId, until: { gt: now } },
    }),
    listSecretAllowances(ctx, { tokenId }, now),
  ])

  return [
    ...tools.map((row): TokenAllowance => ({
      kind: "tool",
      serverId: row.serverId,
      serverName: serverName(ctx, row.server),
      toolName: openAllowanceName(ctx, tokenId, row),
      until: row.until,
    })),
    ...sessions.map((row): TokenAllowance => ({
      kind: "tool",
      serverId: row.serverId,
      serverName: serverName(ctx, row.server),
      toolName: openSessionAllowanceName(ctx, tokenId, row),
      session: row.session,
      sessionCode: askerCode(row.session),
      until: row.until,
    })),
    ...sites.map((row): TokenAllowance => ({
      kind: "site",
      host: openSiteAllowance(ctx, row),
      until: row.until,
    })),
    ...secrets.map((row): TokenAllowance => ({
      kind: "secret",
      secretId: row.secretId,
      secretName: row.secretName,
      origin: row.origin,
      until: row.until,
      once: row.once,
    })),
  ].sort(
    (a, b) =>
      (a.until?.getTime() ?? Number.MAX_SAFE_INTEGER) -
      (b.until?.getTime() ?? Number.MAX_SAFE_INTEGER),
  )
}

/**
 * The owner ends an allowance before its time: that tool or site asks again.
 * With `session`, the one that session has.
 */
export async function endAllowance(
  ctx: VaultContext,
  tokenId: string,
  target:
    | { kind: "tool"; serverId: string; toolName: string; session?: string }
    | { kind: "site"; host: string }
    | { kind: "secret"; secretId: string; origin: string },
): Promise<void> {
  await requireToken(ctx, tokenId)

  if (target.kind === "secret") {
    await endSecretAllowance(ctx, {
      tokenId,
      secretId: target.secretId,
      origin: target.origin,
    })
  } else if (target.kind === "tool" && target.session !== undefined) {
    await db().apiTokenSessionAllowance.deleteMany({
      where: {
        tokenId,
        session: target.session,
        serverId: target.serverId,
        toolName: {
          in: levelNameKeys(ctx, target.serverId, target.toolName),
        },
      },
    })
  } else if (target.kind === "tool") {
    await db().apiTokenToolAllowance.deleteMany({
      where: {
        tokenId,
        serverId: target.serverId,
        toolName: {
          in: levelNameKeys(ctx, target.serverId, target.toolName),
        },
      },
    })
  } else {
    await db().apiTokenSiteAllowance.deleteMany({
      where: { tokenId, host: { in: siteAllowanceHosts(ctx, target.host) } },
    })
  }
}

/** Deletes allowances that have run out. */
export async function pruneAllowances(now = new Date()): Promise<number> {
  const where = { until: { lte: now } }
  const [tools, sessions, sites, secrets] = await Promise.all([
    db().apiTokenToolAllowance.deleteMany({ where }),
    db().apiTokenSessionAllowance.deleteMany({ where }),
    db().apiTokenSiteAllowance.deleteMany({ where }),
    // "Always" ones have no end, and stay.
    db().apiTokenSecretAllowance.deleteMany({ where }),
  ])

  return tools.count + sessions.count + sites.count + secrets.count
}
