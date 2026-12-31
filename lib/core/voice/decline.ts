import { db } from "../db"
import { isOpen } from "../permission-rules"
import { decidePermission } from "../permissions"
import { sentToPhone } from "./channel"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"

/** How often a request that changes under the no is declined anew. */
const TRIES = 3

/**
 * The owner declines a permission request from their phone, as Not now on
 * PCP's page does (a memory to share stays the assistant's own, a tab goes
 * back to it). The one answer the phone gives: a no runs nothing and writes no
 * level, so it needs no page, and a yes is never given here.
 *
 * Only a request this phone was sent as an `approval`, or one its own token
 * made; any other reads as none at all. It declines what the request asks now,
 * also when a change was folded in since the phone was told: a no to more is
 * still a no. One that is over already is left as it ended.
 */
export async function declineFromPhone(
  scope: VoiceScope,
  requestId: string,
): Promise<void> {
  for (let tries = 0; ; tries++) {
    const row = await db().permissionRequest.findFirst({
      where: { id: requestId, vaultId: scope.vaultId },
      select: { tokenId: true, status: true, expiresAt: true },
    })

    if (
      !row ||
      (row.tokenId !== scope.tokenId &&
        !sentToPhone(scope.vaultId, scope.tokenId, requestId))
    ) {
      throw new VoiceError("not_found", "This phone was sent no such request.")
    }

    if (!isOpen(row)) return

    if (tries === TRIES) {
      throw new VoiceError("paced", "The request keeps changing; try again.", {
        retry_after_ms: 1_000,
      })
    }

    // Without a revision: whatever it asks at this moment.
    await decidePermission(scope.ctx, requestId, "decline", {
      publicUrl: scope.publicUrl,
    })
  }
}
