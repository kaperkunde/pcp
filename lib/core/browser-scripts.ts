import { createHash } from "node:crypto"

import type { Prisma } from "@/lib/generated/prisma/client"

import { requireLiveToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { invalid } from "./errors"
import { registrableDomain } from "./registrable-domain"
import { siteKey } from "./fetch/rules"
import {
  openRuleKey,
  ruleKey,
  ruleKeys,
  sealedRuleKey,
  sealRuleRows,
} from "./fetch-rule-keys"
import { newId } from "./ids"
import { groupIdOf } from "./token-group-rows"
import { PERMISSION_TTL_MS } from "./permission-rules"

/**
 * Whether the browser's evaluate may run an assistant's script at a site
 * (browser/evaluate.ts), per token: the owner's answer to a `script_use`
 * request, which shows the site and the whole script.
 *
 * "Allow scripts at this site" and "Block scripts at this site" are a level,
 * kept as a web_fetch_rule of kind "script" keyed by the site (siteKey: the
 * host, and a port that is not the scheme's own), as exits are: the token's
 * own, or for all tokens, the token's own winning. Only the owner writes one,
 * by their answer or on the token's page; nothing an assistant sends does.
 * Without a line evaluate asks.
 *
 * While a script runs the tab reaches its own site's registrable domain
 * (scriptReaches: any host of the same eTLD+1 by the public suffix list,
 * never an IP address, localhost or a public suffix) and the extra hosts the
 * owner allowed for that site: a web_fetch_rule of kind "script_reach", one
 * row per site and host (key "<site>\n<host>", sealed as a script's is),
 * written only by the owner's yes to a `script_use` request that named the
 * hosts (executeScriptUse, `reach`), never by anything an assistant sends.
 *
 * "Run it once" is not a level: an allowance for that one script, in that
 * tab at that site, held in memory until the call the answer makes takes
 * it (or the request would have expired), never saved and never exported.
 */

const KIND = "script"
const REACH_KIND = "script_reach"
const ALL = "all"

export type ScriptLevel = "allowed" | "blocked"

function asLevel(value: string | null | undefined): ScriptLevel | null {
  return value === "allowed" || value === "blocked" ? value : null
}

/** The scopes a token's lines are read from: its own, its group's, all tokens'. */
async function scopesOf(
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<string[]> {
  const groupId = await groupIdOf(tokenId, client)
  return groupId ? [tokenId, groupId, ALL] : [tokenId, ALL]
}

/** The token's level for scripts at a site: the first scope's; null asks. */
export async function decideScript(
  ctx: VaultContext,
  tokenId: string,
  site: string,
): Promise<ScriptLevel | null> {
  const scopes = await scopesOf(tokenId)
  const rows = await db().webFetchRule.findMany({
    where: {
      vaultId: ctx.vaultId,
      kind: KIND,
      key: { in: ruleKeys(ctx, KIND, site) },
      scope: { in: scopes },
    },
  })

  return (
    scopes
      .map((scope) => asLevel(rows.find((row) => row.scope === scope)?.access))
      .find((level) => level !== null) ?? null
  )
}

/**
 * Writes the token's own level for scripts at a site (null tokenId: for all
 * tokens). The owner's alone: their answer to a request, or the token's page.
 */
export async function writeScriptAccess(
  ctx: VaultContext,
  tokenId: string | null,
  site: string,
  access: ScriptLevel,
): Promise<void> {
  const scope = tokenId ?? ALL
  const vaultId = ctx.vaultId
  const id = newId()

  await sealRuleRows(ctx, KIND, site)
  await db().webFetchRule.upsert({
    where: {
      vaultId_scope_kind_key: {
        vaultId,
        scope,
        kind: KIND,
        key: ruleKey(ctx, KIND, site),
      },
    },
    create: {
      id,
      vaultId,
      tokenId,
      scope,
      kind: KIND,
      ...sealedRuleKey(ctx, id, KIND, site),
      access,
      addedBy: "owner",
    },
    update: { access },
  })
}

export type ScriptSiteView = {
  site: string
  access: ScriptLevel
  /** Extra hosts allowed for the site's scripts. */
  reach: string[]
  /** The line is the token's group's, where it has none of its own. */
  inGroup: boolean
}

/** The token's own lines for scripts and its group's, for its page. */
export async function listScriptSites(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
): Promise<ScriptSiteView[]> {
  const scopes = (await scopesOf(tokenId, client)).filter(
    (scope) => scope !== ALL,
  )
  const rows = await client.webFetchRule.findMany({
    where: { vaultId: ctx.vaultId, kind: KIND, scope: { in: scopes } },
  })

  const reach = (await reachRows(ctx, tokenId, client)).filter(
    (row) => row.scope !== ALL,
  )
  const own = new Set(
    rows
      .filter((row) => row.scope === tokenId)
      .map((row) => openRuleKey(ctx, row)),
  )

  return rows
    .filter((row) => row.scope === tokenId || !own.has(openRuleKey(ctx, row)))
    .flatMap((row) => {
      const access = asLevel(row.access)
      const site = openRuleKey(ctx, row)

      return access
        ? [
            {
              site,
              access,
              reach: [
                ...new Set(
                  reach
                    .map((each) => openRuleKey(ctx, each).split("\n"))
                    .filter(([at]) => at === site)
                    .map(([, host]) => host!),
                ),
              ].sort(),
              inGroup: row.scope !== tokenId,
            },
          ]
        : []
    })
    .sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0))
}

/** Takes away a token's own line for scripts at a site: evaluate asks again. */
export async function removeScriptSite(
  ctx: VaultContext,
  tokenId: string,
  site: string,
): Promise<void> {
  const { groupId } = await requireLiveToken(ctx, tokenId)

  if (typeof site !== "string" || site === "" || site.length > 300) {
    throw invalid("Name the site.")
  }

  await db().webFetchRule.deleteMany({
    where: {
      vaultId: ctx.vaultId,
      kind: KIND,
      scope: tokenId,
      key: { in: ruleKeys(ctx, KIND, site) },
    },
  })

  // The extra hosts allowed for the site go with it.
  for (const row of await reachRows(ctx, tokenId)) {
    if (row.scope !== groupId && reachSite(openRuleKey(ctx, row)) === site) {
      await db().webFetchRule.delete({ where: { id: row.id } })
    }
  }
}

const MAX_REACH_HOSTS = 10

/**
 * A host an owner or an assistant names for a script to reach, as siteKey
 * writes it (lower case, a port only when given): a name, never an address
 * with a scheme or path, an IP address or localhost. Null if it is none.
 */
export function normalizeReachHost(input: unknown): string | null {
  if (typeof input !== "string") return null

  const host = input.trim().toLowerCase().replace(/\.$/, "")

  if (
    host.length > 253 ||
    !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host)
  ) {
    return null
  }

  const name = host.replace(/:\d+$/, "")

  return name.includes(".") && !/^[\d.]+$/.test(name) ? host : null
}

/** The hosts of a `reach` argument, normalized and once each; null if one is no host. */
export function reachHosts(input: readonly unknown[]): string[] | null {
  const hosts = new Set<string>()

  for (const each of input) {
    const host = normalizeReachHost(each)
    if (!host) return null
    hosts.add(host)
  }

  return hosts.size <= MAX_REACH_HOSTS ? [...hosts] : null
}

/** The host part of a siteKey (the port taken off). */
function hostnameOf(site: string): string {
  return site.replace(/:\d+$/, "")
}

/**
 * Whether a script at `site` may reach `host` (both as siteKey writes
 * them): the same registrable domain by the public suffix list, or one of
 * the extra hosts the owner allowed. Never for an IP address, localhost or
 * a public suffix (github.io hosts are each their own site), whatever the
 * extras say about them; the same site itself always.
 */
export function scriptReaches(
  site: string,
  host: string,
  extras: ReadonlySet<string> = new Set(),
): boolean {
  if (host === site) return true

  const name = hostnameOf(host)
  const own = registrableDomain(hostnameOf(site))

  if (own !== null && registrableDomain(name) === own) return true

  return (
    registrableDomain(name) !== null && (extras.has(host) || extras.has(name))
  )
}

async function reachRows(
  ctx: VaultContext,
  tokenId: string,
  client: Prisma.TransactionClient = db(),
) {
  return client.webFetchRule.findMany({
    where: {
      vaultId: ctx.vaultId,
      kind: REACH_KIND,
      scope: { in: await scopesOf(tokenId, client) },
    },
  })
}

function reachSite(key: string): string {
  return key.split("\n")[0]!
}

/** The extra hosts the owner allowed scripts at `site` to reach for this token. */
export async function allowedReach(
  ctx: VaultContext,
  tokenId: string,
  site: string,
): Promise<Set<string>> {
  const hosts = new Set<string>()

  for (const row of await reachRows(ctx, tokenId)) {
    const [at, host] = openRuleKey(ctx, row).split("\n")

    if (at === site && host && row.access === "allowed") hosts.add(host)
  }

  return hosts
}

/**
 * Keeps hosts as ones the token's scripts at a site may reach. The owner's
 * alone: their yes to a `script_use` request, for the hosts they ticked.
 */
export async function writeScriptReach(
  ctx: VaultContext,
  tokenId: string,
  site: string,
  hosts: readonly string[],
): Promise<void> {
  const vaultId = ctx.vaultId

  for (const host of hosts) {
    const name = `${site}\n${host}`
    const id = newId()

    await sealRuleRows(ctx, REACH_KIND, name)
    await db().webFetchRule.upsert({
      where: {
        vaultId_scope_kind_key: {
          vaultId,
          scope: tokenId,
          kind: REACH_KIND,
          key: ruleKey(ctx, REACH_KIND, name),
        },
      },
      create: {
        id,
        vaultId,
        tokenId,
        scope: tokenId,
        kind: REACH_KIND,
        ...sealedRuleKey(ctx, id, REACH_KIND, name),
        access: "allowed",
        addedBy: "owner",
      },
      update: { access: "allowed" },
    })
  }
}

/** The site an address is at, for scripts; null for one that is no site. */
export function scriptSiteOf(address: string): string | null {
  try {
    const url = new URL(address)
    return url.protocol === "http:" || url.protocol === "https:"
      ? siteKey(url)
      : null
  } catch {
    return null
  }
}

/** A script's fingerprint, for the request's key and the once allowance. */
export function scriptDigest(script: string): string {
  return createHash("sha256").update(script).digest("base64url")
}

type Once = {
  tokenId: string
  tabId: string
  site: string
  script: string
  /** The extra hosts the owner let this run reach: part of what was allowed. */
  reach?: readonly string[]
}

const ONCE = Symbol.for("pcp.browser-scripts.once")

function onceMap(): Map<string, number> {
  const holder = globalThis as unknown as { [ONCE]?: Map<string, number> }
  holder[ONCE] ??= new Map()
  return holder[ONCE]
}

function onceKey({ tokenId, tabId, site, script, reach }: Once): string {
  return [
    tokenId,
    tabId,
    site,
    scriptDigest(script),
    [...(reach ?? [])].sort().join(","),
  ].join("\n")
}

/** The owner's "Run it once": this script, in this tab, at this site. */
export function allowScriptOnce(once: Once): void {
  const map = onceMap()
  const now = Date.now()

  for (const [key, until] of map) {
    if (until < now) map.delete(key)
  }

  map.set(onceKey(once), now + PERMISSION_TTL_MS)
}

/** Takes a once allowance for this very script, if there is one. */
export function takeScriptOnce(once: Once): boolean {
  const map = onceMap()
  const key = onceKey(once)
  const until = map.get(key)
  map.delete(key)
  return until !== undefined && until >= Date.now()
}

/** Drops a once allowance the call did not take (the tab moved on). */
export function dropScriptOnce(once: Once): void {
  onceMap().delete(onceKey(once))
}
