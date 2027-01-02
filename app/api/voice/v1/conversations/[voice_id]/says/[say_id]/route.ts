import { z } from "zod"

import { deviceChannel, reportSay } from "@/lib/core/voice/channel"
import { chatReport } from "@/lib/core/voice/chat"
import { noteSound } from "@/lib/core/voice/measure"
import { sayIdOf, voiceIdOf } from "@/lib/core/voice/route-params"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const REPORT = z.object({
  state: z.enum(["started", "finished", "interrupted", "skipped", "failed"]),
  spoken_chars: z.number().int().min(0),
  at: z.string().max(40),
})

/** The phone's playback report (contract 5.3). */
export const POST = voiceRoute(
  { body: REPORT },
  async (scope, body, _request, params) => {
    const channel = deviceChannel(
      scope.vaultId,
      scope.tokenId,
      voiceIdOf(params.voice_id),
      { create: false },
    )
    const sayId = sayIdOf(params.say_id)
    const ofChat = chatReport(
      scope.ctx,
      channel,
      sayId,
      body.state,
      body.spoken_chars,
    )
    // A chat's line from before PCP restarted is only in the chat.
    if (!ofChat || channel.says.has(sayId)) {
      reportSay(channel, sayId, body.state)
      if (body.state === "started") noteSound(scope.ctx, channel, sayId)
    }
  },
)
