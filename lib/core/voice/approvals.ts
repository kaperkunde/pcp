import { noteApproval, noteApprovalEnded, noteConfigChanged } from "./channel"
import { onVoiceConfigChanged } from "./config"
import { onOwnerAsked, onRequestEnded } from "./link"

/**
 * What PCP tells a phone of by itself (contract 5.1): a change of the voice
 * settings (`config_changed`), and the permission requests: those of the
 * session pinned to its conversation, shown as a card with the link, and
 * when they end. The label is the one the assistant's own link got, and the
 * details are PCP's own facts to say aloud (approval-details.ts); nothing
 * the owner alone reads (a group's or folder's name) is ever in either. What
 * the request does goes beside them as `facts` (approval-facts.ts), and after
 * it what the assistant said it is for as `why`, its own words. A
 * spoken word answers nothing: the owner presses the button on PCP's page,
 * declines with a tap on the phone (decline.ts), or knocks on one they trust
 * once it read the facts out in full (knock.ts).
 *
 * Every stream, turn and voice tool calls watchApprovals; subscribing again
 * changes nothing.
 */

const WATCHING = Symbol.for("pcp.voice-approvals")

export function watchApprovals(): void {
  const holder = globalThis as unknown as { [WATCHING]?: Array<() => void> }

  holder[WATCHING] ??= [
    onOwnerAsked((asked) =>
      noteApproval(
        asked.vaultId,
        asked.tokenId,
        {
          request_id: asked.requestId,
          label: asked.label,
          ...(asked.details ? { details: asked.details } : {}),
          ...(asked.facts ? { facts: asked.facts } : {}),
          // Never the assistant's word alone: only beside the facts.
          ...(asked.facts && asked.why ? { why: asked.why } : {}),
          knock: asked.knock ?? false,
          revision: asked.revision ?? "",
          url: asked.url,
          ...(asked.helper ? { helper: asked.helper } : {}),
          at: new Date().toISOString(),
        },
        asked.expiresAt,
        [asked.asker ?? null, asked.connection ?? null],
      ),
    ),
    onRequestEnded(({ vaultId, requestId, outcome }) =>
      noteApprovalEnded(vaultId, requestId, outcome),
    ),
    onVoiceConfigChanged((vaultId) => noteConfigChanged(vaultId, "voice")),
  ]
}

/** Tests, beside forgetVoiceLink: subscribe again. */
export function forgetApprovalWatch(): void {
  const holder = globalThis as unknown as { [WATCHING]?: Array<() => void> }
  holder[WATCHING]?.forEach((stop) => stop())
  delete holder[WATCHING]
}
