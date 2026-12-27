/**
 * Small fetch helpers shared by the schema download and API calls: a body
 * reader that stops at a byte limit and a readable reason for a failure,
 * both @kaperkunde/security's, and leaving a body unread.
 */

export { describeFetchError, readCapped } from "@kaperkunde/security/net"

export async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {})
}
