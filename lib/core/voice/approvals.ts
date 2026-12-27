import { linkLabel } from "../owner-link"
import { PERMISSION_TTL_MS } from "../permission-rules"
import { noteApproval, noteApprovalEnded } from "./channel"
import { onOwnerAsked, onRequestEnded } from "./link"

/**
 * The permission requests a phone hears of (contract 5.1): those of the
 * session pinned to its conversation, shown as a card with the link, and
 * when they end. The label is the one the assistant's own link got; nothing
 * the owner alone reads (a group's or folder's name) is ever in it. A
 * spoken yes answers nothing: the owner presses the button on PCP's page.
 *
 * Every stream, turn and voice tool calls watchApprovals; subscribing again
 * changes nothing.
 */

const WATCHING = Symbol.for("pcp.voice-approvals")

export function watchApprovals(): void {
  const holder = globalThis as unknown as { [WATCHING]?: Array<() => void> }

  holder[WATCHING] ??= [
    onOwnerAsked(({ vaultId, tokenId, requestId, label, url }) =>
      noteApproval(
        vaultId,
        tokenId,
        {
          request_id: requestId,
          label: linkLabel(label),
          url,
          at: new Date().toISOString(),
        },
        Date.now() + PERMISSION_TTL_MS,
      ),
    ),
    onRequestEnded(({ vaultId, requestId, outcome }) =>
      noteApprovalEnded(vaultId, requestId, outcome),
    ),
  ]
}

/** Tests, beside forgetVoiceLink: subscribe again. */
export function forgetApprovalWatch(): void {
  const holder = globalThis as unknown as { [WATCHING]?: Array<() => void> }
  holder[WATCHING]?.forEach((stop) => stop())
  delete holder[WATCHING]
}
