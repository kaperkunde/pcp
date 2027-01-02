import { watchApprovals } from "@/lib/core/voice/approvals"
import { freeForWords } from "@/lib/core/voice/background"
import {
  deviceChannel,
  noteComing,
  type PostedTurn,
  postTurn,
  turnNotSent,
  turnSent,
} from "@/lib/core/voice/channel"
import { chatTurn } from "@/lib/core/voice/chat"
import { turnFiles } from "@/lib/core/voice/files"
import { checkCrossed } from "@/lib/core/voice/line-check"
import { readLineSettings } from "@/lib/core/voice/line-config"
import { noteTurn } from "@/lib/core/voice/measure"
import { refuseWhileStopping } from "@/lib/core/voice/restart"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { checkCompaction, sendTurn } from "@/lib/core/voice/sessions"
import { TURN_BODY, withBar } from "@/lib/core/voice/turns"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** One turn of the owner's (contract 5.4), idempotent by turn_id. */
export const POST = voiceRoute(
  { body: TURN_BODY },
  async (scope, posting, _request, params) => {
    const voiceId = voiceIdOf(params.voice_id)
    // The phone would not hear that it arrived, and send it once more.
    refuseWhileStopping()
    watchApprovals()
    const channel = deviceChannel(scope.vaultId, scope.tokenId, voiceId)
    const chat = await chatTurn(scope, channel, posting)
    if (chat) {
      return { turn_id: posting.turn_id, n: posting.n, route: chat.route }
    }
    const { phoneBar } = await readLineSettings(scope.ctx)
    const body = withBar(posting, phoneBar)

    const arrived = noteComing(channel, body)
    let posted: PostedTurn

    try {
      const [checked] = await Promise.all([
        checkCrossed(scope, channel, body),
        checkCompaction(scope, channel, body),
      ])
      const files = await turnFiles(scope.ctx, voiceId, body.files ?? [])
      posted = postTurn(channel, body, files, checked, (turn) =>
        noteTurn(scope.ctx, channel, posting, turn, {
          bar: phoneBar,
          decided: checked !== null && checked.verdict.outcome !== "unsure",
        }),
      )
    } finally {
      arrived()
    }

    if (posted.route === "message") {
      try {
        await sendTurn(
          scope,
          posted.sessionId,
          posted.message,
          channel.provider,
        )
      } catch (error) {
        // It stays in the inbox; the phone posts it again.
        turnNotSent(channel, body.turn_id)
        throw error
      }

      if (turnSent(channel, body.turn_id)) {
        freeForWords(scope, channel, posted.sessionId)
      }
    }

    return { turn_id: body.turn_id, n: body.n, route: posted.route }
  },
)
