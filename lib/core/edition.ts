import { z } from "zod"

import { MAX_LOG_DAYS, MIN_LOG_DAYS } from "./cleanup/limits"
import { PcpError } from "./errors"
import { RESOURCE_BOUNDS } from "./resources/limits"

/**
 * Which PCP this is: the one an owner runs on their own machine ("self"),
 * or one pcp.gg runs for them ("hosted"). It is read from the environment,
 * which the owner of a hosted PCP cannot touch, so it binds as firmly as a
 * build flag would; one image serves both.
 *
 * - `PCP_EDITION`: "self" (or unset) or "hosted". Anything else stops PCP:
 *   a typo must not quietly turn the hosted limits off.
 * - `PCP_FEATURES` (hosted only): `name=on|off` pairs, comma separated,
 *   over the hosted table below, so pcp.gg can turn a feature on or off
 *   per plan. A self-hosted PCP has every feature and ignores it.
 * - `PCP_LIMITS` (hosted only): JSON, the operator's caps (HostedCaps),
 *   each field over the hosted default; the owner may set a lower value,
 *   never a higher one.
 * - `PCP_PCPGG_KEY`, `PCP_PUBLIC_URL`, `PCP_SETUP_CLAIM_SHA256` (hosted
 *   only): what pcp.gg hands the PCP it runs (HostedEnv).
 *
 * A feature that is off is refused where it would run, in words that say
 * so (`notInEditionMessage`): a tool answers a `not_in_edition` tool error
 * (tools/edition.ts), a Server Action an ActionState error with that code
 * (`requireFeature`, through lib/server/action-state.ts `guarded`). Pages
 * read the table through the `features` context the dashboard layout
 * hands down (components/features-context.tsx); never `NEXT_PUBLIC_`.
 *
 * Nothing here reads the vault or a host setting, and nothing of the vault
 * is decided by it but what runs.
 */

export type Edition = "self" | "hosted"

/** Everything a PCP may have or not, per edition. A closed list. */
export const FEATURES = [
  /** Chromium for the vault, and everything on it (browser flows, the challenge solve). */
  "browser",
  /** Published pages. */
  "publishedPages",
  /** Files shared with others: share_file and a store's public links. */
  "fileSharing",
  /** Private addresses anywhere: allowPrivate, web fetch's private line, http:// mail and calendars. */
  "privateAddresses",
  /** The update check, Install and restart, update_pcp and the installer's watch. */
  "updates",
  /** Dynamic DNS, HTTPS, pcp.gg, the public address and the cleanup's schedule, as the owner's to set. */
  "hostSettings",
  /** run_code's sandbox container. */
  "sandbox",
  /** SSH servers, storage folders and SSH exits. */
  "ssh",
  /** Services and VPN exits on the owner's SSH server. */
  "services",
] as const

export type Feature = (typeof FEATURES)[number]

/** Which features a PCP has. */
export type FeatureTable = Readonly<Record<Feature, boolean>>

const SELF_FEATURES: FeatureTable = Object.freeze({
  browser: true,
  publishedPages: true,
  fileSharing: true,
  privateAddresses: true,
  updates: true,
  hostSettings: true,
  sandbox: true,
  ssh: true,
  services: true,
})

/** Hosted PCP's first round: what pcp.gg does not offer yet is off. */
export const HOSTED_FEATURES: FeatureTable = Object.freeze({
  browser: false,
  publishedPages: false,
  fileSharing: false,
  privateAddresses: false,
  updates: false,
  hostSettings: false,
  sandbox: false,
  ssh: true,
  services: true,
})

/**
 * What a refusal calls each feature, after "does not offer": lower case,
 * no full stop.
 */
export const FEATURE_LABELS: Readonly<Record<Feature, string>> = {
  browser: "the browser",
  publishedPages: "published pages",
  fileSharing: "sharing files with others",
  privateAddresses: "private addresses",
  updates: "updates from inside PCP (pcp.gg updates it for you)",
  hostSettings: "changing the network and cleanup settings",
  sandbox: "the sandbox container",
  ssh: "SSH servers",
  services: "services",
}

const MB_PER_GB = 1024

/**
 * The operator's caps on a hosted PCP: the resource settings (each in its
 * setting's unit, lib/core/resources/), web fetch's pace floor per site and
 * its daily budget, what all of a vault's kept results may hold together,
 * and how many days the request log may be kept.
 */
export type HostedCaps = {
  resources: {
    programMemoryMb: number
    programsAtOnce: number
    fileMb: number
    keptMb: number
    browserIdleMinutes: number
    storeMb: number
    specMb: number
  }
  webFetch: {
    /** The least time between two fetches at one site, whatever the owner sets. */
    minIntervalMs: number
    /** Fetches a day, every token's together. */
    requestsPerDay: number
    /** What those fetches may download a day, in MB. */
    mbPerDay: number
  }
  /** What every token's kept results may hold together, in MB. */
  keptTotalMb: number
  /** The most days the request log is kept. */
  logDays: number
}

/** Hosted PCP's caps where `PCP_LIMITS` names none. */
export const HOSTED_CAPS: HostedCaps = Object.freeze({
  resources: Object.freeze({
    programMemoryMb: 128,
    programsAtOnce: 2,
    fileMb: 64,
    keptMb: 256,
    browserIdleMinutes: RESOURCE_BOUNDS.browserIdleMinutes.min,
    storeMb: 5 * MB_PER_GB,
    specMb: 16,
  }),
  webFetch: Object.freeze({
    minIntervalMs: 250,
    requestsPerDay: 5_000,
    mbPerDay: 2 * MB_PER_GB,
  }),
  keptTotalMb: 1 * MB_PER_GB,
  logDays: 365,
})

/** Bounds on what PCP_LIMITS may say: a cap past them is a mistake. */
export const HOSTED_CAP_BOUNDS = {
  webFetchMinIntervalMs: { min: 0, max: 60_000 },
  webFetchRequestsPerDay: { min: 1, max: 10_000_000 },
  webFetchMbPerDay: { min: 1, max: 1_000_000 },
  keptTotalMb: {
    min: RESOURCE_BOUNDS.keptMb.min,
    max: RESOURCE_BOUNDS.keptMb.max,
  },
  logDays: { min: MIN_LOG_DAYS, max: MAX_LOG_DAYS },
} as const

function int(bound: { min: number; max: number }) {
  return z.number().int().min(bound.min).max(bound.max)
}

const LIMITS_SCHEMA = z.strictObject({
  resources: z
    .strictObject({
      programMemoryMb: int(RESOURCE_BOUNDS.programMemoryMb).optional(),
      programsAtOnce: int(RESOURCE_BOUNDS.programsAtOnce).optional(),
      fileMb: int(RESOURCE_BOUNDS.fileMb).optional(),
      keptMb: int(RESOURCE_BOUNDS.keptMb).optional(),
      browserIdleMinutes: int(RESOURCE_BOUNDS.browserIdleMinutes).optional(),
      storeMb: int(RESOURCE_BOUNDS.storeMb).optional(),
      specMb: int(RESOURCE_BOUNDS.specMb).optional(),
    })
    .optional(),
  webFetch: z
    .strictObject({
      minIntervalMs: int(HOSTED_CAP_BOUNDS.webFetchMinIntervalMs).optional(),
      requestsPerDay: int(HOSTED_CAP_BOUNDS.webFetchRequestsPerDay).optional(),
      mbPerDay: int(HOSTED_CAP_BOUNDS.webFetchMbPerDay).optional(),
    })
    .optional(),
  keptTotalMb: int(HOSTED_CAP_BOUNDS.keptTotalMb).optional(),
  logDays: int(HOSTED_CAP_BOUNDS.logDays).optional(),
})

/** A setting of PCP_EDITION, PCP_FEATURES or PCP_LIMITS PCP cannot use. */
export class EditionConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EditionConfigError"
  }
}

type Env = Record<string, string | undefined>

/** The edition the environment names. */
export function editionOf(env: Env): Edition {
  const raw = env.PCP_EDITION?.trim().toLowerCase()

  if (!raw || raw === "self") {
    return "self"
  }

  if (raw === "hosted") {
    return "hosted"
  }

  throw new EditionConfigError(
    `PCP_EDITION is "${env.PCP_EDITION}": it is "self", "hosted" or unset.`,
  )
}

/** PCP_FEATURES over the hosted table: `ssh=off,services=on`. */
export function parseFeatures(raw: string | undefined): FeatureTable {
  const table: Record<Feature, boolean> = { ...HOSTED_FEATURES }
  const seen = new Set<string>()

  for (const part of (raw ?? "").split(",")) {
    const pair = part.trim()

    if (!pair) {
      continue
    }

    const match = /^([A-Za-z]+)\s*=\s*(on|off)$/i.exec(pair)

    if (!match) {
      throw new EditionConfigError(
        `PCP_FEATURES has "${pair}": each entry is name=on or name=off.`,
      )
    }

    const name = match[1] as string
    const feature = FEATURES.find((known) => known === name)

    if (!feature) {
      throw new EditionConfigError(
        `PCP_FEATURES names "${name}", which is not a feature: ${FEATURES.join(", ")}.`,
      )
    }

    if (seen.has(feature)) {
      throw new EditionConfigError(`PCP_FEATURES names "${feature}" twice.`)
    }

    seen.add(feature)
    table[feature] = (match[2] as string).toLowerCase() === "on"
  }

  return Object.freeze(table)
}

/** PCP_LIMITS over the hosted caps. */
export function parseLimits(raw: string | undefined): HostedCaps {
  if (!raw?.trim()) {
    return HOSTED_CAPS
  }

  let json: unknown

  try {
    json = JSON.parse(raw)
  } catch {
    throw new EditionConfigError("PCP_LIMITS is not JSON.")
  }

  const parsed = LIMITS_SCHEMA.safeParse(json)

  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.join(".") || "PCP_LIMITS"

    throw new EditionConfigError(
      `PCP_LIMITS: ${where}: ${issue?.message ?? "not a valid value"}.`,
    )
  }

  const given = parsed.data
  const resources = { ...HOSTED_CAPS.resources, ...given.resources }

  // What PCP keeps has to hold the largest file (resources/state.ts).
  for (const holder of ["keptMb", "storeMb"] as const) {
    if (resources[holder] < resources.fileMb) {
      throw new EditionConfigError(
        `PCP_LIMITS: resources.${holder} (${resources[holder]}) is less than resources.fileMb (${resources.fileMb}).`,
      )
    }
  }

  return Object.freeze({
    resources: Object.freeze(resources),
    webFetch: Object.freeze({ ...HOSTED_CAPS.webFetch, ...given.webFetch }),
    keptTotalMb: given.keptTotalMb ?? HOSTED_CAPS.keptTotalMb,
    logDays: given.logDays ?? HOSTED_CAPS.logDays,
  })
}

/**
 * What pcp.gg hands a hosted PCP besides its limits:
 *
 * - `PCP_PCPGG_KEY`: the account's connection key. PCP connects to pcp.gg
 *   with it (network/pcpgg.ts) and the owner never pastes one.
 * - `PCP_PUBLIC_URL`: the address assistants are told (https://<name>.pcp.gg),
 *   in place of one the owner pins (lib/server/public-url.ts).
 * - `PCP_SETUP_CLAIM_SHA256`: the SHA-256, in hex, of the claim token on the
 *   setup link pcp.gg shows the buyer; setup and its restore step refuse
 *   anyone without it (setup-claim.ts).
 *
 * Each may be missing (a hosted PCP without a key is not reachable, one
 * without a claim cannot be set up); one that is there but malformed stops
 * PCP at boot.
 */
export type HostedEnv = {
  pcpggKey: string | null
  publicUrl: string | null
  setupClaimSha256: string | null
}

const PCPGG_KEY = /^pcpgg_[A-Za-z0-9_-]{16,250}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

export function parseHostedEnv(env: Env): HostedEnv {
  const key = env.PCP_PCPGG_KEY?.trim() || null
  const url = env.PCP_PUBLIC_URL?.trim() || null
  const claim = env.PCP_SETUP_CLAIM_SHA256?.trim().toLowerCase() || null

  if (key && !PCPGG_KEY.test(key)) {
    throw new EditionConfigError(
      "PCP_PCPGG_KEY is not a pcp.gg connection key.",
    )
  }

  let publicUrl: string | null = null

  if (url) {
    let parsed: URL

    try {
      parsed = new URL(url)
    } catch {
      throw new EditionConfigError("PCP_PUBLIC_URL is not an address.")
    }

    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search ||
      parsed.hash
    ) {
      throw new EditionConfigError(
        "PCP_PUBLIC_URL is an https:// origin, with no path, query or login.",
      )
    }

    publicUrl = parsed.origin
  }

  if (claim && !SHA256_HEX.test(claim)) {
    throw new EditionConfigError(
      "PCP_SETUP_CLAIM_SHA256 is a SHA-256 in hex (64 characters).",
    )
  }

  return { pcpggKey: key, publicUrl, setupClaimSha256: claim }
}

type Config = {
  edition: Edition
  features: FeatureTable
  caps: HostedCaps | null
  env: HostedEnv | null
}

/** What the environment says, read once per distinct value. */
let cached: { key: string; config: Config } | undefined

function config(env: Env = process.env): Config {
  const key = JSON.stringify([
    env.PCP_EDITION,
    env.PCP_FEATURES,
    env.PCP_LIMITS,
    env.PCP_PCPGG_KEY,
    env.PCP_PUBLIC_URL,
    env.PCP_SETUP_CLAIM_SHA256,
  ])

  if (cached?.key === key) {
    return cached.config
  }

  const which = editionOf(env)
  const result: Config =
    which === "hosted"
      ? {
          edition: which,
          features: parseFeatures(env.PCP_FEATURES),
          caps: parseLimits(env.PCP_LIMITS),
          env: parseHostedEnv(env),
        }
      : { edition: which, features: SELF_FEATURES, caps: null, env: null }

  cached = { key, config: result }
  return result
}

/**
 * Reads the environment now, throwing EditionConfigError for a setting PCP
 * cannot use; called at boot, so a mistake stops PCP before it serves.
 */
export function checkEditionConfig(env: Env = process.env): Edition {
  return config(env).edition
}

export function edition(): Edition {
  return config().edition
}

export function isHosted(): boolean {
  return edition() === "hosted"
}

/** Every feature, on or off, as this PCP has them. */
export function features(): FeatureTable {
  return config().features
}

export function featureOn(name: Feature): boolean {
  return config().features[name]
}

/** The operator's caps on a hosted PCP; null for a self-hosted one. */
export function hostedCaps(): HostedCaps | null {
  return config().caps
}

/**
 * What pcp.gg hands a hosted PCP (HostedEnv); null for a self-hosted one,
 * which ignores those variables.
 */
export function hostedEnv(): HostedEnv | null {
  return config().env
}

/**
 * Whether the machine's settings (dynamic DNS, HTTPS, pcp.gg, the public
 * address, the cleanup's schedule) are pcp.gg's rather than the owner's:
 * the `hostSettings` feature off. Then the network follows HostedEnv
 * alone (network/, lib/server/public-url.ts) and the owner's forms show
 * what pcp.gg set, read only.
 */
export function hostSettingsManaged(): boolean {
  return !featureOn("hostSettings")
}

/** What a refusal of an off feature says, for an assistant or the owner. */
export function notInEditionMessage(feature: Feature): string {
  // Not a feature still to come: pcp.gg keeps these settings itself.
  if (feature === "hostSettings") {
    return MANAGED_MESSAGE
  }

  return `This PCP is hosted by pcp.gg, which does not offer ${FEATURE_LABELS[feature]} yet.`
}

/** What a refused change of a setting pcp.gg keeps says. */
export const MANAGED_MESSAGE =
  "This PCP is hosted by pcp.gg, which manages this setting for you."

/**
 * A feature this PCP does not have, asked for anyway. A PcpError
 * ("forbidden"), so anything that turns one into words keeps the message;
 * a tool's answer carries the code `not_in_edition` (tools/outcome.ts
 * expectedPcpError), a Server Action's too (lib/server/action-state.ts).
 */
export class NotInEditionError extends PcpError {
  readonly feature: Feature

  constructor(feature: Feature) {
    super("forbidden", notInEditionMessage(feature))
    this.name = "NotInEditionError"
    this.feature = feature
  }
}

/** Throws NotInEditionError unless this PCP has the feature. */
export function requireFeature(feature: Feature): void {
  if (!featureOn(feature)) {
    throw new NotInEditionError(feature)
  }
}
