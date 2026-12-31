import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { channelsOf } from "./channel"

/**
 * Whose a file of a voice conversation is (files.ts), told from the row
 * alone: apart from what keeps one, since the store of kept results asks it
 * (tool-results.ts claimVoiceFiles).
 */

/** The conversation, as a kept file names it: a hash that says nothing. */
export const voiceCallMark = (ctx: VaultContext, voiceId: string): string =>
  keyedHash(ctx.dek, "pcp voice call", voiceId)

/**
 * Whether a token may have a file of that conversation: the one its session
 * speaks with, or spoke with before the call moved on. While PCP knows of
 * none (it restarted, or the session has not spoken yet) the file's id is the
 * credential, as the voice id is: only the session was told it.
 */
export function mayTakeVoiceFile(
  ctx: VaultContext,
  tokenId: string,
  mark: string,
): boolean {
  const channel = channelsOf(ctx.vaultId).find(
    ({ voiceId }) => voiceCallMark(ctx, voiceId) === mark,
  )
  const speaker = channel?.speakerTokenId ?? null

  return (
    speaker === null || speaker === tokenId || channel!.left.tokens.has(tokenId)
  )
}
