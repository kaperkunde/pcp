import { VoiceError } from "@/lib/core/voice/errors"
import { providerIn } from "@/lib/core/voice/route-params"
import { lookupSession } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The session a start had not seen yet (contract 6.4). */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  async (scope, _body, request) => {
    const routineId = new URL(request.url).searchParams.get("routine_id")

    if (!routineId || !/^[A-Za-z0-9_-]{1,200}$/.test(routineId)) {
      throw new VoiceError("validation", "routine_id is not a valid id.", {
        field: "routine_id",
      })
    }

    return lookupSession(scope, routineId, providerIn(request))
  },
)
