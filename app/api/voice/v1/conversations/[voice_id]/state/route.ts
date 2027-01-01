import { z } from "zod"

import { deviceChannel, setCallState } from "@/lib/core/voice/channel"
import { endChat } from "@/lib/core/voice/chat"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { tellGuests } from "@/lib/core/voice/session-join"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const STATE = z.object({
  state: z.enum(["live", "muted", "ended"]),
  at: z.string().max(40),
})

/** The call's state (contract 5.5). */
export const POST = voiceRoute(
  { body: STATE },
  async (scope, body, _request, params) => {
    const channel = deviceChannel(
      scope.vaultId,
      scope.tokenId,
      voiceIdOf(params.voice_id),
    )
    if (body.state === "ended") await endChat(scope.ctx, channel)
    setCallState(channel, body.state)
    await tellGuests(scope, channel)
  },
)
