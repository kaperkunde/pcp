import { watchApprovals } from "@/lib/core/voice/approvals"
import { freeForWords } from "@/lib/core/voice/background"
import {
  deviceChannel,
  postTurn,
  turnNotSent,
  turnSent,
} from "@/lib/core/voice/channel"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { checkCompaction, sendTurn } from "@/lib/core/voice/sessions"
import { TURN_BODY } from "@/lib/core/voice/turns"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** One turn of the owner's (contract 5.4), idempotent by turn_id. */
export const POST = voiceRoute(
  { body: TURN_BODY },
  async (scope, body, _request, params) => {
    const voiceId = voiceIdOf(params.voice_id)
    watchApprovals()
    const channel = deviceChannel(scope.vaultId, scope.tokenId, voiceId)
    await checkCompaction(scope, channel, body)
    const posted = postTurn(channel, body)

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

      turnSent(channel, body.turn_id)
      freeForWords(scope, channel, posted.sessionId)
    }

    return { turn_id: body.turn_id, n: body.n, route: posted.route }
  },
)
