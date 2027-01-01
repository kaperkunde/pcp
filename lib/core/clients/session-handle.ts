import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

import { base32, fromBase32 } from "../call-handles"
import { labelKey, sha256Hex } from "../crypto"

/**
 * Session handles: how one conversation of a token is told from the others
 * where its client names none. search hands one out (gateway.ts), and the
 * assistant passes it back as `session` with its later calls, so it holds
 * over a reconnect, a shared connection and a restart of PCP.
 *
 *   ps_<when it was made, a random number, a MAC over both and the token>
 *
 * Stateless, as call handles are: PCP keeps no list. The MAC's key is the
 * vault's, so nobody else can make one, and it works for its token only. It
 * is what an "Allow for this session" is given to, so it goes back to the
 * assistant it was made for and nowhere else: PCP stores and shows only a
 * hash of it (askers.ts), and never logs it.
 */

const KEY_LABEL = "pcp session handle v1"
const PREFIX = "ps_"
const TIME_BYTES = 6
const RANDOM_BYTES = 16
const BODY_BYTES = TIME_BYTES + RANDOM_BYTES
const MAC_BYTES = 16

/** The most characters a `session` argument may have; a handle has fewer. */
export const MAX_SESSION_CHARS = 200

function mac(dek: Buffer, tokenId: string, body: Buffer): Buffer {
  return createHmac("sha256", labelKey(dek, KEY_LABEL))
    .update(`${tokenId}\n`)
    .update(body)
    .digest()
    .subarray(0, MAC_BYTES)
}

/** A new session's handle, for this token. */
export function makeSessionHandle(
  dek: Buffer,
  tokenId: string,
  now = Date.now(),
): string {
  const body = Buffer.alloc(BODY_BYTES)
  body.writeUIntBE(now, 0, TIME_BYTES)
  randomBytes(RANDOM_BYTES).copy(body, TIME_BYTES)

  return `${PREFIX}${base32(Buffer.concat([body, mac(dek, tokenId, body)]))}`
}

export type KnownSession = {
  /** The handle's hash: what PCP keeps in its place. */
  hash: string
  /** When PCP handed it out. */
  since: Date
}

/** The session a handle stands for; null when PCP did not make it for this token. */
export function readSessionHandle(
  dek: Buffer,
  tokenId: string,
  text: string | undefined,
): KnownSession | null {
  const handle = text?.trim() ?? ""

  if (!handle.startsWith(PREFIX) || handle.length > MAX_SESSION_CHARS) {
    return null
  }

  const bytes = fromBase32(handle.slice(PREFIX.length))

  if (bytes?.length !== BODY_BYTES + MAC_BYTES) {
    return null
  }

  const body = bytes.subarray(0, BODY_BYTES)

  return timingSafeEqual(bytes.subarray(BODY_BYTES), mac(dek, tokenId, body))
    ? {
        hash: sha256Hex(handle),
        since: new Date(body.readUIntBE(0, TIME_BYTES)),
      }
    : null
}
