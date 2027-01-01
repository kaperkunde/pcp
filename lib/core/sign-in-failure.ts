import type { OAuthDiscoveryState } from "@modelcontextprotocol/client"

import { isPlainHttpAddress } from "./constants"
import { isPcpError, PcpError } from "./errors"

/**
 * Why an OAuth sign-in did not finish, kept where the owner and an assistant
 * look: as the status line of a server that waits for its sign-in
 * (`auth_required`). It starts with fixed words, so what reads the tools of a
 * server that is not connected keeps it instead of writing that it needs
 * connecting over it. The next sign-in that works clears it.
 */
const FAILED = "The last sign-in failed: "

/** What a provider said is quoted at most this long. */
const MAX_REASON = 400

type SignInStatus = { status?: string; statusMessage?: string }

/** The reason a failed sign-in left on a server, or null. */
export function failedSignIn(server: SignInStatus): string | null {
  return server.status === "auth_required" &&
    server.statusMessage?.startsWith(FAILED)
    ? server.statusMessage.slice(FAILED.length)
    : null
}

/** The status line for a reason (signInFailureReason's words). */
export function failedSignInMessage(reason: string): string {
  return `${FAILED}${reason}`
}

/** A server that waits for its sign-in: why the last one failed, if it did. */
export function needsSignInMessage(
  server: { name: string } & SignInStatus,
): string {
  const reason = failedSignIn(server)

  return reason !== null
    ? failedSignInMessage(reason)
    : `${server.name} needs to be connected: open it in PCP and choose Connect.`
}

/**
 * A failed sign-in in one line. An answer that is no OAuth error (a proxy's
 * page, say) is not quoted: the SDK puts its whole body in the message.
 */
export function signInFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const line = message
    .replace(
      /Invalid OAuth error response:[\s\S]*/,
      "the sign-in server's answer was not an OAuth one",
    )
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, MAX_REASON)

  return isPcpError(error) ? line : `PCP could not finish signing in (${line}).`
}

/**
 * The sign-in's token address is plain http. The MCP spec wants https there
 * and the SDK refuses anything else but this machine, though only once it
 * has a code to exchange: after the owner signed in for nothing.
 */
export class PlainHttpSignIn extends PcpError {
  constructor(name: string) {
    super(
      "state",
      `${name} hands out its sign-in tokens over plain http, and PCP finishes an OAuth sign-in only over https. Give PCP the server's https address, or use an access token in a header instead of OAuth (Authentication, under Advanced on its page).`,
    )
    this.name = "PlainHttpSignIn"
  }
}

/** Throws PlainHttpSignIn when the SDK would refuse the token address. */
export function requireSecureSignIn(
  server: { name: string },
  discovery: OAuthDiscoveryState,
): void {
  // Without metadata the SDK takes /token at the authorization server.
  const token =
    discovery.authorizationServerMetadata?.token_endpoint ??
    new URL("/token", discovery.authorizationServerUrl).toString()

  if (isPlainHttpAddress(token)) {
    throw new PlainHttpSignIn(server.name)
  }
}

/**
 * Said before an OAuth server is added, from its addresses alone: nothing at
 * them is asked yet. An endpoint's token address is known from its schema; a
 * server's is likely where the server is, but can be elsewhere.
 */
export function plainHttpSignInWarning(server: {
  url: string
  tokenUrl?: string
}): string | null {
  const instead =
    "Use an https address, or an access token in a header instead of OAuth."

  if (server.tokenUrl !== undefined) {
    return isPlainHttpAddress(server.tokenUrl)
      ? `OAuth cannot be finished here: the tokens come from a plain http address, and PCP signs in with OAuth only over https. ${instead}`
      : null
  }

  return isPlainHttpAddress(server.url)
    ? `OAuth probably cannot be finished here: the address is plain http, and PCP signs in with OAuth only over https, so this works only when the server's sign-in is at an https address. Otherwise: ${instead[0]!.toLowerCase()}${instead.slice(1)}`
    : null
}
