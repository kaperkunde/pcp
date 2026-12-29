import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { db } from "../db"
import { getSetting, setSetting } from "../settings"
import { MAX_REMEMBERED_JOINS } from "./limits"

/**
 * Which sessions a voice conversation only joined: work of the owner's that
 * was there before the call. Deleting the conversation, weeks later perhaps,
 * must not take it along, so this is kept where the call itself is not: as
 * keyed hashes in a sealed setting, which say nothing of the call, the newest
 * MAX_REMEMBERED_JOINS of them. They outlive the conversation, since a
 * deletion can be asked again.
 */

const SETTING_JOINED = "voiceJoined"

const markOf = (ctx: VaultContext, voiceId: string, sessionId: string) =>
  keyedHash(ctx.dek, "pcp voice joined", `${voiceId}\n${sessionId}`).slice(
    0,
    32,
  )

const parse = (stored: string | null) =>
  stored ? (JSON.parse(stored) as string[]) : []

/** Written before the session hears of the call. */
export async function noteJoined(
  ctx: VaultContext,
  voiceId: string,
  sessionId: string,
): Promise<void> {
  const mark = markOf(ctx, voiceId, sessionId)

  await db().$transaction(async (tx) => {
    const known = parse(await getSetting(ctx, SETTING_JOINED, tx))
    if (known.includes(mark)) return

    await setSetting(
      ctx,
      SETTING_JOINED,
      JSON.stringify([...known, mark].slice(-MAX_REMEMBERED_JOINS)),
      tx,
    )
  })
}

export async function wasJoined(
  ctx: VaultContext,
  voiceId: string,
  sessionId: string,
): Promise<boolean> {
  return parse(await getSetting(ctx, SETTING_JOINED)).includes(
    markOf(ctx, voiceId, sessionId),
  )
}
