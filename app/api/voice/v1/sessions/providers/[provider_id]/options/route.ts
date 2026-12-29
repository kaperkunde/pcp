import { providerIdOf } from "@/lib/core/voice/route-params"
import { sessionChoices } from "@/lib/core/voice/session-providers"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The models and environments a session can be started with there. */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope, _body, _request, params) =>
    sessionChoices(scope, providerIdOf(params.provider_id)),
)
