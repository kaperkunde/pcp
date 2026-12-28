import { deviceChannel, noteFallback } from "@/lib/core/voice/channel"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { FALLBACK_BODY } from "@/lib/core/voice/turns"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** A line the phone said itself, as the session did not speak in time. */
export const POST = voiceRoute(
  { body: FALLBACK_BODY },
  async (scope, body, _request, params) => {
    const channel = deviceChannel(
      scope.vaultId,
      scope.tokenId,
      voiceIdOf(params.voice_id),
      { create: false },
    )
    noteFallback(channel, body)
  },
)
