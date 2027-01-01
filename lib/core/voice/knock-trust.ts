import { createPublicKey, type KeyObject, verify } from "node:crypto"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { PcpError } from "../errors"
import { closePendingRequests } from "../permission-close"

/**
 * Which phone's knocks the owner trusts to answer a request (knock.ts): one
 * public key per phone, kept sealed with its token. Only the owner's yes on
 * PCP's page puts one there (the `knock_trust` request, which no knock
 * answers); their no is remembered, and what takes it away again is the
 * owner on the token's page, the phone itself, or the token's end. A restore
 * never brings one back.
 */

/** ask: never answered. off: refused, or taken away since. */
export type KnockState = "ask" | "on" | "off"

export type KnockTrustAsk = {
  /** P-256, as X9.63 (65 bytes) in base64. */
  publicKey: string
}

export const KNOCK_COLUMNS = { knockKey: true, knockOff: true } as const

type KnockRow = { knockKey: Uint8Array | null; knockOff: boolean }

export const knockStateOf = (row: KnockRow): KnockState =>
  row.knockKey ? "on" : row.knockOff ? "off" : "ask"

const aad = (tokenId: string) => `api_token:${tokenId}:knock`

/** A live phone of the owner's: no other token ever holds such a key. */
const livePhone = (ctx: VaultContext, tokenId: string) => ({
  id: tokenId,
  vaultId: ctx.vaultId,
  voiceDevice: true,
  revokedAt: null,
})

/** The state, and the key trusted now; null for what is no live phone. */
export async function readKnock(
  ctx: VaultContext,
  tokenId: string,
): Promise<{ state: KnockState; publicKey: string | null } | null> {
  const row = await db().apiToken.findFirst({
    where: livePhone(ctx, tokenId),
    select: KNOCK_COLUMNS,
  })

  return (
    row && {
      state: knockStateOf(row),
      publicKey: row.knockKey
        ? decryptString(ctx.dek, Buffer.from(row.knockKey), aad(tokenId))
        : null,
    }
  )
}

/** A phone's public key as OpenSSL takes it; null when it is not one. */
export function knockKey(publicKey: string): KeyObject | null {
  const bytes = Buffer.from(publicKey, "base64")

  if (
    bytes.length !== 65 ||
    bytes[0] !== 4 ||
    bytes.toString("base64") !== publicKey
  ) {
    return null
  }

  try {
    // Refuses a point that is not on the curve.
    return createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: bytes.subarray(1, 33).toString("base64url"),
        y: bytes.subarray(33).toString("base64url"),
      },
    })
  } catch {
    return null
  }
}

/** Whether that key signed this knock on this version of this request. */
export function knockSigned(
  publicKey: string,
  requestId: string,
  revision: string,
  signature: string,
): boolean {
  const key = knockKey(publicKey)

  if (!key) return false

  try {
    return verify(
      "sha256",
      Buffer.from(`pcp-knock-1\n${requestId}\n${revision}`, "utf8"),
      key,
      Buffer.from(signature, "base64"),
    )
  } catch {
    return false
  }
}

/** The owner's yes on PCP's page, kept with the phone's token. */
export async function trustKnocks(
  ctx: VaultContext,
  tokenId: string,
  { publicKey }: KnockTrustAsk,
): Promise<string> {
  const { count } = await db().apiToken.updateMany({
    where: livePhone(ctx, tokenId),
    data: {
      knockKey: asBytes(encryptString(ctx.dek, publicKey, aad(tokenId))),
      knockOff: false,
    },
  })

  if (count !== 1) {
    throw new PcpError("state", "This is no longer a phone signed in to PCP.")
  }

  return "You can now approve a request with two knocks on this phone, once it has read the request out."
}

/** The owner's no to such a request: remembered, and no key stays. */
export async function refuseKnocks(
  ctx: VaultContext,
  tokenId: string,
): Promise<void> {
  await db().apiToken.updateMany({
    where: livePhone(ctx, tokenId),
    data: { knockKey: null, knockOff: true },
  })
}

/**
 * Takes the trust away, by the owner on the token's page or by the phone. A
 * request for it that still waits goes too: a yes to it would undo this.
 */
export async function endKnockTrust(
  ctx: VaultContext,
  tokenId: string,
): Promise<void> {
  await closePendingRequests(
    { vaultId: ctx.vaultId, tokenId, kind: "knock_trust" },
    "withdrawn",
  )
  await refuseKnocks(ctx, tokenId)
}

/** What the owner reads before they trust the phone. */
export function describeKnockTrust(phone: string): {
  title: string
  lines: string[]
  warning: string
} {
  return {
    title: `Let knocks on "${phone}" approve requests?`,
    lines: [
      "Two knocks on this phone then approve the request it just read out to you, once, without opening PCP. That can be any request, also one that deletes or sends something.",
      "A knock counts only after the phone read out in full what would happen. A request that is too long for that or cannot be said plainly, and one where you type or choose something, still needs PCP's page.",
      "A knock never sets a level or a standing rule. This yes approves no request that waits now.",
      "You can take this away at any time on the phone's page under Assistants; it ends with the phone's token.",
    ],
    warning:
      "Whoever holds this phone during a call can knock. PCP checks that the knock was signed by this phone, for exactly what it was sent to read out; that it read it to the end and felt the knock is the phone's word. Agree only if you just asked for this in the app on your own phone.",
  }
}
