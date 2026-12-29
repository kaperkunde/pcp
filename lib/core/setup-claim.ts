import { createHash, timingSafeEqual } from "node:crypto"

import { hostedEnv, isHosted } from "./edition"
import { PcpError } from "./errors"
import { getHostSetting, setHostSetting } from "./host-settings"

/**
 * Who may set up a hosted PCP (lib/core/edition.ts): whoever holds the
 * claim token on the setup link pcp.gg showed the buyer. pcp.gg hands the
 * PCP only its SHA-256 (`PCP_SETUP_CLAIM_SHA256`); the setup page and its
 * restore step refuse anyone without the token, so nobody who finds a fresh
 * instance first can make it theirs.
 *
 * A claim sets up one vault: once setup or a restore made one, its hash is
 * kept as a host setting (`setup.claim.used`, the hash only) and the same
 * link is refused, also after the owner deletes the vault. pcp.gg issues a
 * fresh link (a new hash) for the next one. A self-hosted PCP needs no
 * claim.
 */

export const SETUP_CLAIM_USED_KEY = "setup.claim.used"

/** The cookie that carries the token through setup, from the link on. */
export const SETUP_CLAIM_COOKIE = "pcp_setup_claim"

/** How long the cookie lasts: long enough to set up, or to restore. */
export const SETUP_CLAIM_COOKIE_SECONDS = 60 * 60

/** The longest token PCP reads; pcp.gg's are far shorter. */
const MAX_TOKEN_CHARS = 512

export type ClaimState =
  /** No claim needed: a self-hosted PCP. */
  | "open"
  /** The token is the one pcp.gg made, and unused. */
  | "valid"
  /** No token came with the request. */
  | "missing"
  /** A token came, but not the one pcp.gg made. */
  | "wrong"
  /** The link set up a vault already (one since deleted, say). */
  | "used"
  /** pcp.gg gave this PCP no claim: nobody can set it up yet. */
  | "unset"

export function claimRequired(): boolean {
  return isHosted()
}

function sha256Hex(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex")
  const right = Buffer.from(b, "hex")
  return left.length === right.length && timingSafeEqual(left, right)
}

/** What the token says about setting this PCP up. */
export async function setupClaimState(
  token: string | null | undefined,
): Promise<ClaimState> {
  if (!claimRequired()) {
    return "open"
  }

  const expected = hostedEnv()?.setupClaimSha256 ?? null

  if (!expected) {
    return "unset"
  }

  const given = token?.trim() ?? ""

  if (!given || given.length > MAX_TOKEN_CHARS) {
    return given ? "wrong" : "missing"
  }

  if (!sameHex(sha256Hex(given), expected)) {
    return "wrong"
  }

  return (await getHostSetting(SETUP_CLAIM_USED_KEY)) === expected
    ? "used"
    : "valid"
}

/** Whether the token lets this request set PCP up. */
export function claimAllows(state: ClaimState): boolean {
  return state === "open" || state === "valid"
}

/** What the setup page says when the claim does not let it through. */
export function claimRefusal(state: ClaimState): string {
  switch (state) {
    case "used":
      return "This setup link was used already. Open your pcp.gg dashboard for a new one."
    case "unset":
      return "This PCP is not ready to set up yet. Open your pcp.gg dashboard and try again in a minute."
    default:
      return "This PCP is hosted by pcp.gg. Open the setup link on your pcp.gg dashboard to set it up."
  }
}

/** Throws unless the token lets this request set PCP up. */
export async function requireSetupClaim(
  token: string | null | undefined,
): Promise<void> {
  const state = await setupClaimState(token)

  if (!claimAllows(state)) {
    throw new PcpError("forbidden", claimRefusal(state))
  }
}

/** Marks the claim used, once setup or a restore made the vault. */
export async function spendSetupClaim(): Promise<void> {
  const expected = claimRequired() ? hostedEnv()?.setupClaimSha256 : null

  if (expected) {
    await setHostSetting(SETUP_CLAIM_USED_KEY, expected)
  }
}
