import "server-only"

import { cookies } from "next/headers"

import {
  SETUP_CLAIM_COOKIE,
  SETUP_CLAIM_COOKIE_SECONDS,
  setupClaimState,
  type ClaimState,
} from "@/lib/core/setup-claim"
import { isSecureRequest } from "@/lib/server/session"

/**
 * The setup claim of a hosted PCP (lib/core/setup-claim.ts) as the browser
 * carries it: the link's `?claim=` is handed to an action (a page cannot set
 * a cookie), which keeps it in a short-lived cookie for the setup page and
 * its restore step, and drops it once a vault is made.
 */

export async function claimCookie(): Promise<string | null> {
  return (await cookies()).get(SETUP_CLAIM_COOKIE)?.value ?? null
}

/** What the claim this browser holds says. */
export async function currentClaimState(): Promise<ClaimState> {
  return setupClaimState(await claimCookie())
}

export async function writeClaimCookie(token: string): Promise<void> {
  ;(await cookies()).set(SETUP_CLAIM_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: await isSecureRequest(),
    path: "/",
    maxAge: SETUP_CLAIM_COOKIE_SECONDS,
  })
}

export async function clearClaimCookie(): Promise<void> {
  ;(await cookies()).delete(SETUP_CLAIM_COOKIE)
}
