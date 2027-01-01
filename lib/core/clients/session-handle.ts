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
 *
 * A session that hands work to a helper (a subagent) gives it a handle of its
 * own, made from the session's and tied to it (make_helper_handle):
 *
 *   psh_<when the session began, a random number, the session, a MAC>_<name>
 *
 * The session in it is its asker, a hash, so a helper cannot work out its
 * session's handle; the MAC covers the name too. What a helper asks counts as
 * its session's, told apart by the name. Nobody makes one for a session but
 * that session or a helper of it.
 */

const KEY_LABEL = "pcp session handle v1"
const HELPER_KEY_LABEL = "pcp helper handle v1"
const PREFIX = "ps_"
const HELPER_PREFIX = "psh_"
const TIME_BYTES = 6
const RANDOM_BYTES = 16
const BODY_BYTES = TIME_BYTES + RANDOM_BYTES
const MAC_BYTES = 16

/** What a helper handle is for: a session by its handle, or a conversation. */
const ROOTS = ["session", "conversation"] as const
const ROOT_HASH_BYTES = 16
const HELPER_RANDOM_BYTES = 8
const HELPER_BODY_BYTES = TIME_BYTES + HELPER_RANDOM_BYTES + 1 + ROOT_HASH_BYTES

/** The most characters a helper's name may have. */
export const MAX_HELPER_NAME_CHARS = 30

/** Words of letters and digits: nothing that could pass for more than a name. */
const HELPER_NAME =
  /^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[ -][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*$/u

/** The most characters a `session` argument may have; a handle has fewer. */
export const MAX_SESSION_CHARS = 200

function mac(
  dek: Buffer,
  tokenId: string,
  body: Buffer,
  /** A helper's name, as its handle has it; none for a session's own. */
  helper?: string,
): Buffer {
  return createHmac(
    "sha256",
    labelKey(dek, helper === undefined ? KEY_LABEL : HELPER_KEY_LABEL),
  )
    .update(`${tokenId}\n`)
    .update(body)
    .update(helper ?? "")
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
  /** When PCP handed it out; for a helper's, since when its session is known. */
  since: Date
  /** Set where the handle is a helper's. */
  helper?: SessionHelper
}

export type SessionHelper = {
  /** The session it helps, as an asker (askers.ts). */
  of: string
  /** What that session called it. */
  name: string
}

/** A helper's name as PCP shows it; null for one that is no plain name. */
export function helperName(text: string): string | null {
  const name = text.normalize("NFC").trim().replace(/\s+/g, " ")

  return name.length <= MAX_HELPER_NAME_CHARS && HELPER_NAME.test(name)
    ? name.replaceAll("-", " ")
    : null
}

/**
 * A handle for a helper of the session `of` (an asker that is one session,
 * askers.ts), under a name helperName gave.
 */
export function makeHelperHandle(
  dek: Buffer,
  tokenId: string,
  { of, name, since }: SessionHelper & { since: Date },
): string {
  const [kind, hash = ""] = of.split(":")
  const root = ROOTS.findIndex((each) => each === kind)
  const session = Buffer.from(hash, "hex")

  if (root < 0 || session.length !== ROOT_HASH_BYTES) {
    throw new Error("A helper handle is for one session only.")
  }

  const body = Buffer.alloc(TIME_BYTES)
  body.writeUIntBE(since.getTime(), 0, TIME_BYTES)
  const whole = Buffer.concat([
    body,
    randomBytes(HELPER_RANDOM_BYTES),
    Buffer.from([root]),
    session,
  ])
  const called = name.replaceAll(" ", "-")

  return `${HELPER_PREFIX}${base32(Buffer.concat([whole, mac(dek, tokenId, whole, called)]))}_${called}`
}

function readHelperHandle(
  dek: Buffer,
  tokenId: string,
  text: string,
): KnownSession | null {
  const handle = text.normalize("NFC")
  const cut = handle.indexOf("_", HELPER_PREFIX.length)
  const bytes =
    cut < 0 ? null : fromBase32(handle.slice(HELPER_PREFIX.length, cut))

  if (bytes?.length !== HELPER_BODY_BYTES + MAC_BYTES) {
    return null
  }

  const body = bytes.subarray(0, HELPER_BODY_BYTES)
  const called = handle.slice(cut + 1)

  if (
    !timingSafeEqual(
      bytes.subarray(HELPER_BODY_BYTES),
      mac(dek, tokenId, body, called),
    )
  ) {
    return null
  }

  const at = TIME_BYTES + HELPER_RANDOM_BYTES

  return {
    hash: sha256Hex(handle),
    since: new Date(body.readUIntBE(0, TIME_BYTES)),
    helper: {
      of: `${ROOTS[body[at]!]}:${body.subarray(at + 1).toString("hex")}`,
      name: called.replaceAll("-", " "),
    },
  }
}

/** The session a handle stands for; null when PCP did not make it for this token. */
export function readSessionHandle(
  dek: Buffer,
  tokenId: string,
  text: string | undefined,
): KnownSession | null {
  const handle = text?.trim() ?? ""

  if (handle.length > MAX_SESSION_CHARS) {
    return null
  }

  if (handle.startsWith(HELPER_PREFIX)) {
    return readHelperHandle(dek, tokenId, handle)
  }

  if (!handle.startsWith(PREFIX)) {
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
