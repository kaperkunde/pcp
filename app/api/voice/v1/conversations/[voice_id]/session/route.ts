import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { deviceChannel } from "@/lib/core/voice/channel"
import { joinChat, leaving } from "@/lib/core/voice/chat"
import { isChat } from "@/lib/core/voice/chat-kinds"
import { DEVICE_GROUPS } from "@/lib/core/voice/device/catalogue"
import { PROVIDER_ID, SESSION_ID } from "@/lib/core/voice/ids"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { joinSession, tellGuests } from "@/lib/core/voice/session-join"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const JOIN = z.object({
  session_id: SESSION_ID,
  // Null for the default sessions service.
  provider: PROVIDER_ID.nullable(),
  lang: z.enum(["en", "nl"]),
  expressive: z.boolean(),
  voice_tags: z.boolean().optional(),
  show: z.boolean().optional(),
  fills_in: z.boolean().optional(),
  first_line: z.boolean().optional(),
  device_tools: z.array(z.enum(DEVICE_GROUPS)),
  handover: z.boolean().optional(),
})

/** Takes the call to a session that is there already; a repeat is the same. */
export const POST = voiceRoute(
  { body: JOIN, limit: { max: 30, windowMs: 60_000 } },
  async (scope, body, _request, params) => {
    watchApprovals()
    const voiceId = voiceIdOf(params.voice_id)
    const channel = deviceChannel(scope.vaultId, scope.tokenId, voiceId)

    if (isChat(body.session_id)) {
      try {
        return await leaving(scope.ctx, channel, () =>
          joinChat(scope, {
            voiceId,
            sessionId: body.session_id,
            canShow: body.show,
            firstLine: body.first_line,
            wantsHandover: body.handover ?? false,
          }),
        )
      } finally {
        await tellGuests(scope, channel)
      }
    }

    return leaving(scope.ctx, channel, () =>
      joinSession(scope, {
        voiceId,
        sessionId: body.session_id,
        provider: body.provider,
        lang: body.lang,
        expressive: body.expressive,
        voiceTags: body.voice_tags,
        canShow: body.show,
        fillsIn: body.fills_in,
        firstLine: body.first_line,
        deviceTools: body.device_tools,
        wantsHandover: body.handover ?? false,
      }),
    )
  },
)
