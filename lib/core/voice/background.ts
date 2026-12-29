import { afterAnswer } from "../after-answer"
import { BACKGROUND_TOOL } from "../constants"
import { type Channel, noteBackground } from "./channel"
import type { VoiceScope } from "./device-token"
import { BACKGROUND_AFTER_MS } from "./limits"
import { callOnce, requireProvider, runsFreely } from "./sessions"

/**
 * A session that waits on a long command cannot read what the owner says
 * until it ends. Its sessions service may move that work to the background,
 * where it goes on (`background_work` of the Agent Sessions protocol). When
 * PCP asks for it is fixed here, never the session's or a model's choice:
 *
 * 1. The owner's words went to the session as a message, since it was not
 *    listening, and it has said nothing for the first of BACKGROUND_AFTER_MS.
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
 * session's next step, as they would without it.
 */

/** Tests: shorter waits. */
export const BACKGROUND_WAITS = { afterMs: BACKGROUND_AFTER_MS }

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

    try {
      if (!(await canMove(scope, channel))) return

      for (const afterMs of BACKGROUND_WAITS.afterMs) {
        await new Promise((resolve) => {
          setTimeout(resolve, Math.max(0, start + afterMs - Date.now()))
        })
        if (!waits()) return
        await moveWork(scope, channel, sessionId)
      }
    } catch (error) {
      console.error("[voice] running work was not moved", error)
    }
  })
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
