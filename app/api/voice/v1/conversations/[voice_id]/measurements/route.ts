import { deviceChannel } from "@/lib/core/voice/channel"
import { MEASURE_RATE } from "@/lib/core/voice/limits"
import { addMeasurements, MEASUREMENTS_BODY } from "@/lib/core/voice/measure"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * How turns of this conversation went, in numbers. `kept` is 0 while the
 * owner does not let their calls be measured.
 */
export const POST = voiceRoute(
  { body: MEASUREMENTS_BODY, limit: MEASURE_RATE },
  async (scope, body, _request, params) => ({
    kept: await addMeasurements(
      scope.ctx,
      deviceChannel(scope.vaultId, scope.tokenId, voiceIdOf(params.voice_id)),
      body,
    ),
  }),
)
