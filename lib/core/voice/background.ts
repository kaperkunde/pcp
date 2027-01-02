import { afterAnswer } from "../after-answer"
import { releaseCalls } from "../calls/early"
import { BACKGROUND_TOOL } from "../constants"
import { type Channel, noteBackground } from "./channel"
import type { VoiceScope } from "./device-token"
import { callOnce, requireProvider, runsFreely } from "./sessions"
import { tunedNow } from "./tuning-values"

/**
 * A session that waits on a long command cannot read what the owner says
 * until it ends. Its sessions service may move that work to the background,
 * where it goes on (`background_work` of the Agent Sessions protocol). It
 * cannot move a call to an MCP server, so the calls the session has open at
 * PCP itself answer early instead, while their work goes on (calls/early.ts):
 * the first time after `earlyAnswerMs` (tuning-values.ts), and again at each step below,
 * for one it began since. When PCP does either is fixed here, never the
 * session's or a model's choice:
 *
 * 1. The owner's words went to the session as a message, since it was not
 *    listening, and it has said nothing for `backgroundFirstMs`.
 * 2. It is still silent at each of the later ones: it was in a call that
 *    cannot be moved, or read the words and began another long command.
 * 3. The call joined a session that is at work: the message that tells it so
 *    counts as the owner's words.
 *
 * Never for words a held call took or the phone answered itself, once the
 * session spoke or listens, or once the call ended or moved on. Newer words
 * start the wait again.
 *
 * The phone's level for the tool starts at allowed (defaultToolAccess).
 * Nothing depends on it: where the service has no such tool, the owner set
 * a level that does not allow it outright, or it fails, the words wait for the
 * session's next step, as they would without it. An answer that nothing was
 * known to move changes nothing either: the phone is not told that it did, and
 * the next step asks again.
 *
 * The calls at PCP need no tool and no level. Whose they are goes by the token
 * and the client conversation the session last spoke from, as `activity` does
 * (channel.ts noteToolCall): a session that has not spoken yet has none, and
 * the early answer says itself that it may be another session's.
 */

/** Tests: shorter waits than the values of tuning-values.ts. */
export const BACKGROUND_WAITS: { callsMs?: number; afterMs?: number[] } = {}

function waitsOf(vaultId: string) {
  const now = tunedNow(vaultId)
  return {
    callsMs: BACKGROUND_WAITS.callsMs ?? now.earlyAnswerMs,
    afterMs: BACKGROUND_WAITS.afterMs ?? [
      now.backgroundFirstMs,
      now.backgroundSecondMs,
      now.backgroundThirdMs,
    ],
  }
}

/**
 * The owner's words reached `sessionId` as a message: watches over it once
 * the phone has its answer, within the same request.
 */
export function freeForWords(
  scope: VoiceScope,
  channel: Channel,
  sessionId: string,
): void {
  const words = {}
  const { lines } = channel
  channel.unheard = words

  const waits = () =>
    channel.unheard === words &&
    channel.lines === lines &&
    channel.sessionId === sessionId &&
    channel.held === null &&
    channel.call !== "ended"

  afterAnswer(async () => {
    const start = Date.now()
    const { callsMs, afterMs } = waitsOf(channel.vaultId)

    const movable = await canMove(scope, channel).catch((error: unknown) => {
      console.error("[voice] running work cannot be moved", error)
      return false
    })
    // Nothing to free: its first word, which would tell its calls, ends this.
    if (!movable && !channel.speakerTokenId) return

    for (const [step, ms] of [callsMs, ...afterMs].entries()) {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.max(0, start + ms - Date.now()))
      })
      if (!waits()) return
      freeCalls(channel)
      if (!movable || step === 0) continue

      // The service failing leaves the calls at PCP to free all the same.
      await moveWork(scope, channel, sessionId).catch((error: unknown) => {
        console.error("[voice] running work was not moved", error)
      })
    }
  })
}

/** The calls the session has open at PCP answer now, and go on. */
function freeCalls(channel: Channel): void {
  const { vaultId, speakerTokenId: tokenId, speakerSession: session } = channel
  if (tokenId && releaseCalls({ vaultId, tokenId, session }) > 0) {
    noteBackground(channel)
  }
}

/** The service has the tool, and it asks the owner nothing. */
async function canMove(scope: VoiceScope, channel: Channel) {
  const { server } = await requireProvider(scope, channel.provider)
  return runsFreely(server, BACKGROUND_TOOL)
}

async function moveWork(
  scope: VoiceScope,
  channel: Channel,
  sessionId: string,
): Promise<void> {
  // The owner may have changed the level meanwhile.
  if (!(await canMove(scope, channel))) return

  const answer = await callOnce(
    scope,
    channel.provider,
    BACKGROUND_TOOL,
    { session_id: sessionId },
    { rerun: true },
  )

  if (
    answer.done &&
    (answer.value as { moved?: unknown }).moved === true &&
    channel.sessionId === sessionId
  ) {
    noteBackground(channel)
  }
}
