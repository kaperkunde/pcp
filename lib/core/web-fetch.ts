import type { CallToolResult } from "@modelcontextprotocol/server"

import type { Prisma, WebFetchRule } from "@/lib/generated/prisma/client"

import { loadSiteAllowances } from "./allowances"
import { requireLiveToken, requireToken } from "./api-tokens"
import { findBrowserServer, tokenReachesBrowser } from "./browser/server"
import {
  fetchThroughBrowser,
  hasClearance,
  solverAvailable,
} from "./browser/solve"
import {
  FETCH_METHOD_GROUPS,
  TOOL_ACCESS_LEVELS,
  type FetchMethodGroup,
  type FetchSiteLevel,
  type ToolAccess,
} from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { requireFeature, featureOn } from "./edition"
import { invalid, notFound } from "./errors"
import {
  openRuleKey,
  ruleKey,
  ruleKeys,
  sealedRuleKey,
  sealRuleRows,
} from "./fetch-rule-keys"
import { hardPageHint, noteSiteFetch } from "./fetch/hard-page"
import { groupDecides, groupIdOf } from "./token-group-rows"
import { newId } from "./ids"
import { visible, type ShownText } from "./permission-rules"
import {
  fetchWeb,
  withNote,
  type FetchAnswer,
  type FetchOptions,
} from "./fetch/fetch"
import {
  fetchBudgetRefusal,
  spendFetch,
  spendFetchedBytes,
} from "./fetch/budget"
import { MAX_FETCH_RULES } from "./fetch/limits"
import type { ExitDialer } from "./exits/dial"
import { listExitLevels, type ExitLevelView } from "./exits/exits"
import { recordSite, siteCooling } from "./gate"
import { callDeadline, pacedResult, pacedRetryAfter, paceSite } from "./pacing"
import type { FetchArgs } from "./fetch/request"
import {
  emptyRules,
  fromSiteLevel,
  isMethodGroup,
  knowsSite,
  methodGroup,
  normalizeSite,
  resolveFetchAccess,
  resolvePrivateAccess,
  siteKey,
  toSiteLevel,
  type FetchDecision,
  type FetchRuleSet,
} from "./fetch/rules"

/**
 * The levels web_fetch follows, as stored (web_fetch_rule), and what the
 * owner does with them on a token's page. The decision itself is in
 * fetch/rules.ts; the request and the page in fetch/request.ts and
 * fetch/fetch.ts.
 *
 * A site an assistant reaches for the first time gets a line of its own on
 * the token's page, following the method levels, so the owner sees every
 * site it tried and can decide each one. A line can be the token's own or
 * for all tokens; the token's own wins. Private addresses are one more
 * line ("private"), which only the owner sets: blocked without one.
 */

/** The scope of a rule for all tokens; any other scope is a token's id. */
export const ALL_TOKENS = "all"

export type FetchRuleKind = "method" | "site" | "private"

/** The key of the one "private" line a scope can have. */
export const PRIVATE_KEY = "private"

export type FetchPrivateLevel = "allowed" | "blocked"

export type FetchAddedBy = "assistant" | "owner"

export type FetchMethodView = {
  group: FetchMethodGroup
  /** What applies to the token: its own level, its group's, all tokens', or ask. */
  access: ToolAccess
  own: ToolAccess | null
  inGroup: ToolAccess | null
  shared: ToolAccess | null
}

export type FetchSiteView = {
  host: string
  /** The line that applies: the token's own, else its group's, else all tokens'. */
  level: FetchSiteLevel
  own: FetchSiteLevel | null
  inGroup: FetchSiteLevel | null
  shared: FetchSiteLevel | null
  addedBy: FetchAddedBy
  createdAt: Date
  lastFetchedAt: Date | null
}

export type FetchPrivateView = {
  /** What applies to the token: its own line, its group's, all tokens', or blocked. */
  access: FetchPrivateLevel
  own: FetchPrivateLevel | null
  inGroup: FetchPrivateLevel | null
  shared: FetchPrivateLevel | null
}

export type TokenFetchRules = {
  methods: FetchMethodView[]
  sites: FetchSiteView[]
  privateAddresses: FetchPrivateView
  /** Every exit, with this token's level for it (blocked without a line). */
  exits: ExitLevelView[]
}

function asAccess(value: string | null): ToolAccess | null {
  return value !== null &&
    (TOOL_ACCESS_LEVELS as readonly string[]).includes(value)
    ? (value as ToolAccess)
    : null
}

function asAddedBy(value: string): FetchAddedBy {
  return value === "owner" ? "owner" : "assistant"
}

/** Rows with their keys opened (fetch-rule-keys.ts): a site, a method, ... */
function opened(ctx: VaultContext, rows: WebFetchRule[]): WebFetchRule[] {
  return rows.map((row) => ({ ...row, key: openRuleKey(ctx, row) }))
}

/**
 * A token's lines, its group's (token-groups.ts) and all tokens', the
 * group's before the token's own, so the own one is read last and wins.
 */
async function ruleRows(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<WebFetchRule[]> {
  const groupId = await groupIdOf(tokenId, client)
  const rows = opened(
    ctx,
    await client.webFetchRule.findMany({
      where: {
        vaultId: ctx.vaultId,
        scope: { in: [tokenId, ALL_TOKENS, ...(groupId ? [groupId] : [])] },
      },
    }),
  )

  return [
    ...rows.filter((row) => row.scope !== tokenId),
    ...rows.filter((row) => row.scope === tokenId),
  ]
}

/** The rows as the decision reads them: a group's count as the token's own. */
function toRuleSet(rows: WebFetchRule[]): FetchRuleSet {
  const rules = emptyRules()

  for (const row of rows) {
    const shared = row.scope === ALL_TOKENS
    const access = asAccess(row.access)

    if (row.kind === "method") {
      if (access && isMethodGroup(row.key)) {
        ;(shared ? rules.sharedMethods : rules.ownMethods).set(row.key, access)
      }
    } else if (row.kind === "site") {
      const sites = shared ? rules.sharedSites : rules.ownSites
      // A site a token only met, following the methods, leaves its group's
      // level for it standing.
      sites.set(row.key, access ?? sites.get(row.key) ?? null)
    } else if (row.kind === "private" && row.key === PRIVATE_KEY && access) {
      if (shared) {
        rules.sharedPrivate = access
      } else {
        rules.ownPrivate = access
      }
    }
  }

  return rules
}

/** The token's lines and the ones for all tokens, with its sites allowed for now. */
export async function loadFetchRules(
  ctx: VaultContext,
  tokenId: string,
): Promise<FetchRuleSet> {
  const [rows, allowedSites] = await Promise.all([
    ruleRows(ctx, tokenId),
    loadSiteAllowances(ctx, tokenId),
  ])

  return { ...toRuleSet(rows), allowedSites }
}

/** The site a request goes to. */
export function fetchHostOf(args: Pick<FetchArgs, "url">): string {
  return siteKey(new URL(args.url))
}

async function roomForOneMore(vaultId: string): Promise<void> {
  const count = await db().webFetchRule.count({ where: { vaultId } })

  if (count >= MAX_FETCH_RULES) {
    throw invalid(
      `PCP keeps at most ${MAX_FETCH_RULES.toLocaleString("en")} web fetch sites and method settings. Remove some on a token's page first.`,
    )
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  )
}

/**
 * Which level a request from this token gets. A site the token has no line
 * for yet, its own or all tokens', gets one of its own here, following the
 * methods: that is how every site an assistant tried shows on the page.
 */
export async function decideFetch(
  scope: { ctx: VaultContext; tokenId: string },
  args: FetchArgs,
): Promise<SiteDecision> {
  return decideSite(scope, fetchHostOf(args), methodGroup(args.method))
}

/** A request's level, with what it was decided from. */
export type SiteDecision = FetchDecision & {
  host: string
  group: FetchMethodGroup
  rules: FetchRuleSet
  /** The owner allowed this token to reach private addresses. */
  privateAllowed: boolean
}

/**
 * The same decision for one site and method, wherever the request comes
 * from (web_fetch, or the browser opening a page), with the token's rules
 * as they were read.
 */
export async function decideSite(
  scope: { ctx: VaultContext; tokenId: string },
  host: string,
  group: FetchMethodGroup,
): Promise<SiteDecision> {
  const rules = await loadFetchRules(scope.ctx, scope.tokenId)

  if (!knowsSite(rules, host)) {
    await roomForOneMore(scope.ctx.vaultId)
    const id = newId()

    try {
      await db().webFetchRule.create({
        data: {
          id,
          vaultId: scope.ctx.vaultId,
          tokenId: scope.tokenId,
          scope: scope.tokenId,
          kind: "site",
          ...sealedRuleKey(scope.ctx, id, "site", host),
          access: null,
          addedBy: "assistant",
        },
      })
    } catch (error) {
      // Two first fetches at once: the other one made the line.
      if (!isUniqueViolation(error)) {
        throw error
      }
    }

    rules.ownSites.set(host, null)
  }

  return {
    ...resolveFetchAccess(rules, host, group),
    host,
    group,
    rules,
    privateAllowed: resolvePrivateAccess(rules),
  }
}

/** The lines for all tokens only: what a tab the owner opened follows. */
export async function loadSharedFetchRules(
  ctx: VaultContext,
): Promise<FetchRuleSet> {
  return toRuleSet(
    opened(
      ctx,
      await db().webFetchRule.findMany({
        where: { vaultId: ctx.vaultId, scope: ALL_TOKENS },
      }),
    ),
  )
}

/** Whether the owner allowed this token to reach private addresses. */
export async function privateAllowedFor(
  ctx: VaultContext,
  tokenId: string,
): Promise<boolean> {
  return resolvePrivateAccess(await loadFetchRules(ctx, tokenId))
}

/** Notes when a site was last fetched, on the line that decided it. */
export async function recordFetch(
  ctx: VaultContext,
  tokenId: string,
  host: string,
): Promise<void> {
  const now = new Date()
  const vaultId = ctx.vaultId
  const key = { in: ruleKeys(ctx, "site", host) }
  const own = await db().webFetchRule.updateMany({
    where: { vaultId, scope: tokenId, kind: "site", key },
    data: { lastFetchedAt: now },
  })

  if (own.count > 0) {
    return
  }

  const groupId = await groupIdOf(tokenId)
  const group = groupId
    ? await db().webFetchRule.updateMany({
        where: { vaultId, scope: groupId, kind: "site", key },
        data: { lastFetchedAt: now },
      })
    : { count: 0 }

  if (group.count === 0) {
    await db().webFetchRule.updateMany({
      where: { vaultId, scope: ALL_TOKENS, kind: "site", key },
      data: { lastFetchedAt: now },
    })
  }
}

/**
 * The owner's "Always allow this site" or "Block this site", answering an
 * assistant's request: the token's own line, as a tool's answer sets the
 * token's own level.
 */
export async function writeSiteAccess(
  ctx: VaultContext,
  tokenId: string,
  host: string,
  access: ToolAccess,
): Promise<void> {
  const vaultId = ctx.vaultId
  const id = newId()

  await sealRuleRows(ctx, "site", host)
  await db().webFetchRule.upsert({
    where: where(ctx, tokenId, "site", host),
    create: {
      id,
      vaultId,
      tokenId,
      scope: tokenId,
      kind: "site",
      ...sealedRuleKey(ctx, id, "site", host),
      access,
      addedBy: "assistant",
    },
    update: { access },
  })
}

/**
 * Runs an allowed request and notes that the site was fetched. Whether it
 * may reach private addresses is read as it runs, so an answer the owner
 * gives later follows the token's line as it is then.
 *
 * A site that answers a GET with its check of its visitors
 * (fetch/challenge.ts) is read again through the vault's browser
 * (browser/solve.ts) where the owner added one and Chromium is there; a
 * site the browser passed lately is read through it first, and the plain
 * request is the fallback. Any other request is sent once. An answer that
 * is still the check ends with one line on what the owner can do.
 *
 * Every request waits for the site's turn (lib/core/pacing/): each one
 * fetch/fetch.ts sends, redirects on the site included, and the read
 * through the browser, each up to the one deadline. On a hosted PCP each
 * one also counts against the day's budget (fetch/budget.ts).
 */
export async function runFetch(
  ctx: VaultContext,
  tokenId: string,
  args: FetchArgs,
  {
    publicUrl,
    fetcher = fetchWeb,
    solver = fetchThroughBrowser,
    available = solverAvailable,
    clearance = hasClearance,
    deadline = callDeadline(),
    exit,
  }: {
    publicUrl: string
    /**
     * The exit the request goes out through, opened for this call
     * (exits/use.ts); PCP's own address without. A page read through an
     * exit is never read again through the browser, which would send it
     * from PCP's own address.
     */
    exit?: ExitDialer
    /**
     * The latest each request may still go, under pacing: a request
     * straight from an assistant's call or the owner's answer, by default.
     */
    deadline?: number
    fetcher?: (args: FetchArgs, options?: FetchOptions) => Promise<FetchAnswer>
    /** The read through the browser; the real one when left out. */
    solver?: typeof fetchThroughBrowser
    /** Whether the browser can read pages here. */
    available?: typeof solverAvailable
    /** Whether the browser passed the site's check lately. */
    clearance?: typeof hasClearance
  },
): Promise<CallToolResult> {
  const host = fetchHostOf(args)
  const pace = async (site: string) => {
    const broke = await fetchBudgetRefusal()
    if (broke) return pacedResult(broke)
    // A site cooling down (lib/core/gate/) is not asked at all.
    const cooling = siteCooling(ctx, site)
    if (cooling) return pacedResult(cooling)
    const paced = await paceSite(ctx, site, "web_fetch", { deadline })
    if (paced) return pacedResult(paced)
    const spent = await spendFetch()
    return spent ? pacedResult(spent) : null
  }
  const options = {
    allowPrivate: await privateAllowedFor(ctx, tokenId),
    publicUrl,
    pace,
    ...(exit ? { exit } : {}),
  }
  const solve = async (): Promise<FetchAnswer> => {
    const paced = await pace(host)

    return paced
      ? { result: paced, challenged: false }
      : solver(ctx, args, options)
  }
  // Whether the browser can read the page is asked only when it would:
  // most sites never check, and the answer can mean loading Playwright.
  const reading = args.method === "GET" && !exit
  let answer: FetchAnswer
  const started = Date.now()

  try {
    if (reading && clearance(ctx.vaultId, host) && (await available(ctx))) {
      answer = await solve()

      if (answer.challenged) {
        answer = await fetcher(args, options)
      }
    } else {
      answer = await fetcher(args, options)

      if (answer.challenged && reading && (await available(ctx))) {
        answer = await solve()
      }
    }
  } catch (error) {
    await recordSite(ctx, host, "web_fetch_site", {
      ok: false,
      ms: Date.now() - started,
    })
    throw error
  }

  await spendFetchedBytes(answer.bytes ?? 0)

  // Counted and read for throttling, unless the gate or pacing refused it.
  const cooled =
    pacedRetryAfter(answer.result) === null
      ? await recordSite(ctx, host, "web_fetch_site", {
          ok: answer.result.isError !== true,
          ms: Date.now() - started,
          ...(answer.bytes !== undefined ? { bytes: answer.bytes } : {}),
          throttle: answer.throttle ?? null,
        })
      : null
  const noted = cooled
    ? withNote(
        answer.result,
        `PCP lets ${host} cool down until ${new Date(cooled.until).toISOString()}: ${cooled.reason}; web_fetch refuses it until then.`,
      )
    : answer.result

  const result = answer.challenged
    ? withNote(noted, await checkHint(ctx, tokenId))
    : answer.refused
      ? withNote(noted, await refusedHint(ctx, tokenId, exit?.name))
      : await withHardPageHint(ctx, tokenId, host, args, answer, noted)

  await recordFetch(ctx, tokenId, host)
  return result
}

/**
 * A page that reads as hard to read as text, or a site fetched again and
 * again in a short while: one line telling an assistant that has PCP's
 * browser to open the page there (#178). Nothing for a token without it.
 */
async function withHardPageHint(
  ctx: VaultContext,
  tokenId: string,
  host: string,
  args: FetchArgs,
  answer: FetchAnswer,
  result: CallToolResult,
): Promise<CallToolResult> {
  if (result.isError === true || args.method !== "GET") {
    return result
  }

  const repeated = noteSiteFetch(tokenId, host)

  if (!answer.hard && !repeated) {
    return result
  }

  const reached = await tokenReachesBrowser(ctx, tokenId)

  return reached ? withNote(result, hardPageHint(reached.slug)) : result
}

/**
 * What an assistant can do about a check web_fetch did not get past: hand
 * the page to the owner in the browser where the token has it, or tell
 * them what would let PCP pass such checks.
 */
async function checkHint(ctx: VaultContext, tokenId: string): Promise<string> {
  const reached = await tokenReachesBrowser(ctx, tokenId)

  if (reached) {
    return `Open it in a tab with ${reached.slug}/tabs (action open) and call ${reached.slug}/hand_over with that tab so the owner can pass the check themselves.`
  }

  if (await findBrowserServer(ctx)) {
    return "The owner can let this token use PCP's browser, where they can pass such checks."
  }

  return "The owner can add the browser on PCP's Browser page; PCP then passes such checks for web_fetch."
}

/**
 * What an assistant can do when a site refuses automated readers outright
 * (#168): PCP's browser opens the page under the owner's own rules for the
 * site, so try it before saying the page cannot be read. Through an exit
 * (a 451 geo-block), the tab takes the same exit.
 */
export async function refusedHint(
  ctx: VaultContext,
  tokenId: string,
  exit?: string,
): Promise<string> {
  const reached = await tokenReachesBrowser(ctx, tokenId)
  const lead = "The site refuses automated readers."

  if (reached) {
    return `${lead} Do not give up: open the page in PCP's browser with ${reached.slug}/tabs (action open${exit ? `, exit "${exit}": tabs open takes exit too` : ""}) and read it with ${reached.slug}/read_page; the owner's own rules for the site apply there.`
  }

  if (await findBrowserServer(ctx)) {
    return `${lead} PCP's browser may open it: the owner can let this token use it.`
  }

  return `${lead} PCP's browser may open it: the owner can add it on PCP's Browser page. A web-reading server of the owner's may also read it.`
}

const CHANGING_METHODS_WARNING =
  "can change or delete things at this address, and sends it the body shown. Only allow it if you expect the assistant to do that there."

/** What the owner is shown before a web request runs. */
export function describeFetchAsk(
  args: FetchArgs,
  {
    privateAllowed = false,
    exitLabel,
  }: {
    privateAllowed?: boolean
    /** The exit's label, when the request goes out through one. */
    exitLabel?: string
  } = {},
): {
  title: string
  lines: string[]
  warning: string | null
  full: ShownText[] | null
} {
  const host = fetchHostOf(args)
  const reading = args.method === "GET" || args.method === "HEAD"
  const headers = Object.entries(args.headers).map(([name, value]) => ({
    name,
    value,
    shown: visible(value, { oneLine: true }),
  }))
  const body = args.body ?? ""
  const clipped = body.length > 2000 ? `${body.slice(0, 1999)}…` : body
  // Anything cut or written out above is there whole, below the lines.
  const cut =
    headers.some(({ value, shown }) => value.length > 200 || shown !== value) ||
    clipped !== body

  return {
    title: reading
      ? `Fetch a page from ${host}?`
      : `Send a ${args.method} request to ${host}?`,
    lines: [
      `Address: ${args.url}`,
      `Method: ${args.method}`,
      ...(headers.length > 0
        ? [
            `Headers: ${headers.map(({ name, value, shown }) => (value.length > 200 ? `${name} (${value.length.toLocaleString("en")} characters): ${visible(value.slice(0, 199), { oneLine: true })}…` : `${name}: ${shown}`)).join("; ")}`,
          ]
        : []),
      ...(body
        ? [`Body (${body.length.toLocaleString("en")} characters):\n${clipped}`]
        : []),
      args.exit
        ? `Through the exit ${args.exit}${exitLabel ? ` (${exitLabel})` : ""}, with none of your secrets; ${privateAllowed ? "the exit's own network too, since you allowed private addresses for this token" : "public addresses only"}`
        : privateAllowed
          ? "From PCP's own address, with none of your secrets; your own network too, since you allowed private addresses for this token"
          : "From PCP's own address, public addresses only, with none of your secrets",
    ],
    warning: reading
      ? null
      : `A ${args.method} request ${CHANGING_METHODS_WARNING}`,
    full: cut
      ? [
          ...(headers.length > 0
            ? [
                {
                  label: "Headers",
                  text: headers
                    .map(({ name, shown }) => `${name}: ${shown}`)
                    .join("\n"),
                },
              ]
            : []),
          ...(body
            ? [
                {
                  label: `Body (${body.length.toLocaleString("en")} characters)`,
                  text: visible(body),
                },
              ]
            : []),
        ]
      : null,
  }
}

// What the owner does on a token's page.

function viewRules(
  rows: WebFetchRule[],
  tokenId: string,
): Omit<TokenFetchRules, "exits"> {
  const own = rows.filter((row) => row.scope === tokenId)
  const shared = rows.filter((row) => row.scope === ALL_TOKENS)
  const inGroup = rows.filter(
    (row) => row.scope !== tokenId && row.scope !== ALL_TOKENS,
  )
  const find = (list: WebFetchRule[], kind: FetchRuleKind, key: string) =>
    list.find((row) => row.kind === kind && row.key === key) ?? null

  const methods = FETCH_METHOD_GROUPS.map((group) => {
    const mine = asAccess(find(own, "method", group)?.access ?? null)
    const all = asAccess(find(shared, "method", group)?.access ?? null)

    const base = asAccess(find(inGroup, "method", group)?.access ?? null)

    return {
      group,
      access: mine ?? base ?? all ?? "ask",
      own: mine,
      inGroup: base,
      shared: all,
    }
  })

  const hosts = [
    ...new Set(rows.filter((row) => row.kind === "site").map((row) => row.key)),
  ]
  const sites = hosts.map((host) => {
    const base = find(inGroup, "site", host)
    const line = find(own, "site", host)
    // Its own line without a level leaves its group's standing (toRuleSet).
    const mine = line?.access === null && base?.access ? null : line
    const all = find(shared, "site", host)
    const governing = (mine ?? base ?? all)!

    return {
      host,
      level: toSiteLevel(asAccess(governing.access)),
      own: mine ? toSiteLevel(asAccess(mine.access)) : null,
      inGroup: base ? toSiteLevel(asAccess(base.access)) : null,
      shared: all ? toSiteLevel(asAccess(all.access)) : null,
      addedBy: asAddedBy(governing.addedBy),
      createdAt: governing.createdAt,
      lastFetchedAt: governing.lastFetchedAt,
    }
  })

  // The sites in use first, then the newest.
  sites.sort(
    (a, b) =>
      (b.lastFetchedAt ?? b.createdAt).getTime() -
      (a.lastFetchedAt ?? a.createdAt).getTime(),
  )

  const privateOf = (row: WebFetchRule | null): FetchPrivateLevel | null => {
    const access = asAccess(row?.access ?? null)
    return access === "allowed" || access === "blocked" ? access : null
  }
  const ownPrivate = privateOf(find(own, "private", PRIVATE_KEY))
  const groupPrivate = privateOf(find(inGroup, "private", PRIVATE_KEY))
  const sharedPrivate = privateOf(find(shared, "private", PRIVATE_KEY))

  return {
    methods,
    sites,
    privateAddresses: {
      // A hosted PCP reaches no private address, whatever a line says.
      access: featureOn("privateAddresses")
        ? (ownPrivate ?? groupPrivate ?? sharedPrivate ?? "blocked")
        : "blocked",
      own: ownPrivate,
      inGroup: groupPrivate,
      shared: sharedPrivate,
    },
  }
}

/** A token's method levels and every site it has a line for. */
export async function listFetchRules(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<TokenFetchRules> {
  await requireToken(ctx, tokenId, client)
  return {
    ...viewRules(await ruleRows(ctx, tokenId, client), tokenId),
    exits: await listExitLevels(ctx, tokenId, client),
  }
}

function parseGroup(value: string): FetchMethodGroup {
  if (isMethodGroup(value)) {
    return value
  }

  throw invalid("Choose one of the methods shown.")
}

function parseLevel(value: string): ToolAccess {
  if ((TOOL_ACCESS_LEVELS as readonly string[]).includes(value)) {
    return value as ToolAccess
  }

  throw invalid("Choose Allowed, Ask you first or Blocked.")
}

function parsePrivateLevel(value: string): FetchPrivateLevel {
  if (value === "allowed" || value === "blocked") {
    return value
  }

  throw invalid("Choose Allowed or Blocked.")
}

export function parseSiteLevel(value: string): FetchSiteLevel {
  return value === "default" ? "default" : parseLevel(value)
}

/** The unique row of a scope's line; seal its rows first (sealRuleRows). */
function where(
  ctx: VaultContext,
  scope: string,
  kind: FetchRuleKind,
  key: string,
) {
  return {
    vaultId_scope_kind_key: {
      vaultId: ctx.vaultId,
      scope,
      kind,
      key: ruleKey(ctx, kind, key),
    },
  }
}

async function findRule(
  ctx: VaultContext,
  scope: string,
  kind: FetchRuleKind,
  key: string,
): Promise<WebFetchRule | null> {
  return db().webFetchRule.findFirst({
    where: {
      vaultId: ctx.vaultId,
      scope,
      kind,
      key: { in: ruleKeys(ctx, kind, key) },
    },
  })
}

/**
 * Takes away the token's own line for a method, a site or private
 * addresses: it follows its group's (token-groups.ts).
 */
export async function clearFetchRule(
  ctx: VaultContext,
  tokenId: string,
  kind: FetchRuleKind,
  key: string,
): Promise<void> {
  await db().webFetchRule.deleteMany({
    where: {
      vaultId: ctx.vaultId,
      scope: tokenId,
      kind,
      key: { in: ruleKeys(ctx, kind, key) },
    },
  })
}

/** The token's own level for a method. */
export async function setFetchMethod(
  ctx: VaultContext,
  tokenId: string,
  group: string,
  access: string,
): Promise<void> {
  const { groupId } = await requireLiveToken(ctx, tokenId)
  const key = parseGroup(group)
  const level = parseLevel(access)
  const shared = await findRule(ctx, ALL_TOKENS, "method", key)

  // Ask needs a line only to override one for all tokens, or its group's.
  if (level === "ask" && !shared && groupId === null) {
    await db().webFetchRule.deleteMany({
      where: { vaultId: ctx.vaultId, scope: tokenId, kind: "method", key },
    })
    return
  }

  const existing = await findRule(ctx, tokenId, "method", key)

  if (!existing) {
    await roomForOneMore(ctx.vaultId)
  }

  await db().webFetchRule.upsert({
    where: where(ctx, tokenId, "method", key),
    create: {
      id: newId(),
      vaultId: ctx.vaultId,
      tokenId,
      scope: tokenId,
      kind: "method",
      key,
      access: level,
      addedBy: "owner",
    },
    update: { access: level },
  })
}

/**
 * Whether this token may reach private addresses: the owner's alone to set.
 * Blocked needs a line only to override all tokens' "allowed", or in a group.
 * A hosted PCP allows none: Allowed is refused there (`not_in_edition`).
 */
export async function setFetchPrivate(
  ctx: VaultContext,
  tokenId: string,
  access: string,
): Promise<void> {
  const { groupId } = await requireLiveToken(ctx, tokenId)
  const level = parsePrivateLevel(access)

  if (level === "allowed") {
    requireFeature("privateAddresses")
  }
  const shared = await findRule(ctx, ALL_TOKENS, "private", PRIVATE_KEY)

  if (
    level === "blocked" &&
    groupId === null &&
    asAccess(shared?.access ?? null) !== "allowed"
  ) {
    await db().webFetchRule.deleteMany({
      where: {
        vaultId: ctx.vaultId,
        scope: tokenId,
        kind: "private",
        key: PRIVATE_KEY,
      },
    })
    return
  }

  const existing = await findRule(ctx, tokenId, "private", PRIVATE_KEY)

  if (!existing) {
    await roomForOneMore(ctx.vaultId)
  }

  await db().webFetchRule.upsert({
    where: where(ctx, tokenId, "private", PRIVATE_KEY),
    create: {
      id: newId(),
      vaultId: ctx.vaultId,
      tokenId,
      scope: tokenId,
      kind: "private",
      key: PRIVATE_KEY,
      access: level,
      addedBy: "owner",
    },
    update: { access: level },
  })
}

/** The token's own level for a site; it gets a line of its own if it had none. */
export async function setFetchSite(
  ctx: VaultContext,
  tokenId: string,
  site: string,
  level: string,
): Promise<void> {
  await requireLiveToken(ctx, tokenId)
  const key = normalizeSite(site)
  const access = fromSiteLevel(parseSiteLevel(level))
  const existing = await findRule(ctx, tokenId, "site", key)
  const shared = existing ? null : await findRule(ctx, ALL_TOKENS, "site", key)

  if (!existing && !shared) {
    await roomForOneMore(ctx.vaultId)
  }

  const id = newId()
  await sealRuleRows(ctx, "site", key)
  await db().webFetchRule.upsert({
    where: where(ctx, tokenId, "site", key),
    create: {
      id,
      vaultId: ctx.vaultId,
      tokenId,
      scope: tokenId,
      kind: "site",
      ...sealedRuleKey(ctx, id, "site", key),
      access,
      // A line the token had through all tokens keeps who first added it.
      addedBy: shared?.addedBy ?? "owner",
      lastFetchedAt: shared?.lastFetchedAt ?? null,
    },
    update: { access },
  })
}

/**
 * The "All tokens" box on a method's or a site's line. Ticked, the level
 * that applies to this token becomes the one for every token, and the
 * token's own line goes (other tokens' own lines still win). Unticked, the
 * line for all tokens goes and this token keeps what it had as its own, so
 * nothing changes for it.
 */
export async function setFetchRuleShared(
  ctx: VaultContext,
  tokenId: string,
  kind: FetchRuleKind,
  rawKey: string,
  shared: boolean,
): Promise<void> {
  const { groupId } = await requireLiveToken(ctx, tokenId)

  if (kind !== "method" && kind !== "site" && kind !== "private") {
    throw invalid("That is neither a method nor a site.")
  }

  const key =
    kind === "method"
      ? parseGroup(rawKey)
      : kind === "private"
        ? PRIVATE_KEY
        : normalizeSite(rawKey)

  if (groupId && (await findRule(ctx, groupId, kind, key))) {
    throw groupDecides()
  }

  const mine = await findRule(ctx, tokenId, kind, key)
  const all = await findRule(ctx, ALL_TOKENS, kind, key)
  const governing = mine ?? all

  if (kind === "site" && !governing) {
    throw notFound("That site")
  }

  // A method without a line asks, private addresses without one are
  // blocked; a site's null follows the methods.
  const access =
    kind === "method"
      ? (asAccess(governing?.access ?? null) ?? "ask")
      : kind === "private"
        ? (asAccess(governing?.access ?? null) ?? "blocked")
        : asAccess(governing!.access)

  // Sharing an Allowed private line would hand it to every token: a hosted
  // PCP allows none.
  if (kind === "private" && access === "allowed") {
    requireFeature("privateAddresses")
  }
  const vaultId = ctx.vaultId
  const keys = { in: ruleKeys(ctx, kind, key) }
  const own = { vaultId, scope: tokenId, kind, key: keys }
  const forAll = { vaultId, scope: ALL_TOKENS, kind, key: keys }
  const meta = {
    addedBy: governing?.addedBy ?? "owner",
    lastFetchedAt: governing?.lastFetchedAt ?? null,
  }
  const id = newId()
  const created = { id, vaultId, kind, ...sealedRuleKey(ctx, id, kind, key) }

  await sealRuleRows(ctx, kind, key)

  if (shared) {
    await db().$transaction([
      db().webFetchRule.upsert({
        where: where(ctx, ALL_TOKENS, kind, key),
        create: {
          ...created,
          scope: ALL_TOKENS,
          tokenId: null,
          access,
          ...meta,
        },
        update: { access },
      }),
      db().webFetchRule.deleteMany({ where: own }),
    ])
    return
  }

  // A method at ask, or private addresses blocked, need no line of their own
  // once all tokens have none.
  if (
    (kind === "method" && access === "ask") ||
    (kind === "private" && access === "blocked")
  ) {
    await db().$transaction([
      db().webFetchRule.deleteMany({ where: forAll }),
      db().webFetchRule.deleteMany({ where: own }),
    ])
    return
  }

  await db().$transaction([
    db().webFetchRule.deleteMany({ where: forAll }),
    db().webFetchRule.upsert({
      where: where(ctx, tokenId, kind, key),
      create: { ...created, scope: tokenId, tokenId, access, ...meta },
      update: { access },
    }),
  ])
}

/** A site the owner adds before any assistant has reached for it. */
export async function addFetchSite(
  ctx: VaultContext,
  tokenId: string,
  input: { site: string; level: string; shared: boolean },
): Promise<string> {
  await requireLiveToken(ctx, tokenId)
  const key = normalizeSite(input.site)
  const access = fromSiteLevel(parseSiteLevel(input.level))
  const vaultId = ctx.vaultId
  const mine = await findRule(ctx, tokenId, "site", key)
  const all = await findRule(ctx, ALL_TOKENS, "site", key)
  const scope = input.shared ? ALL_TOKENS : tokenId

  if (input.shared ? !all && !mine : !mine) {
    await roomForOneMore(vaultId)
  }

  const id = newId()
  await sealRuleRows(ctx, "site", key)
  await db().$transaction([
    db().webFetchRule.upsert({
      where: where(ctx, scope, "site", key),
      create: {
        id,
        vaultId,
        tokenId: input.shared ? null : tokenId,
        scope,
        kind: "site",
        ...sealedRuleKey(ctx, id, "site", key),
        access,
        addedBy: "owner",
      },
      update: { access },
    }),
    // For all tokens, this token's own line would hide it from this token.
    ...(input.shared
      ? [
          db().webFetchRule.deleteMany({
            where: {
              vaultId,
              scope: tokenId,
              kind: "site",
              key: { in: ruleKeys(ctx, "site", key) },
            },
          }),
        ]
      : []),
  ])

  return key
}

/**
 * Takes a site off the token's page: its own line, or, when the line it
 * follows is the one for all tokens, that one (for every token). A site an
 * assistant fetches again comes back, following the methods.
 */
export async function removeFetchSite(
  ctx: VaultContext,
  tokenId: string,
  site: string,
): Promise<void> {
  const { groupId } = await requireLiveToken(ctx, tokenId)
  const key = normalizeSite(site)
  const keys = { in: ruleKeys(ctx, "site", key) }
  const own = await db().webFetchRule.deleteMany({
    where: { vaultId: ctx.vaultId, scope: tokenId, kind: "site", key: keys },
  })

  if (own.count > 0) {
    return
  }

  if (groupId && (await findRule(ctx, groupId, "site", key))) {
    throw groupDecides()
  }

  const all = await db().webFetchRule.deleteMany({
    where: { vaultId: ctx.vaultId, scope: ALL_TOKENS, kind: "site", key: keys },
  })

  if (all.count === 0) {
    throw notFound("That site")
  }
}
