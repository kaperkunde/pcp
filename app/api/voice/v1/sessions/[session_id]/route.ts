import { providerIn, sessionIdOf } from "@/lib/core/voice/route-params"
import { sessionView } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** What a session is doing (contract 6.5). */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope, _body, request, params) =>
    sessionView(
      scope,
      sessionIdOf(params.session_id),
      providerIn(request) ?? undefined,
    ),
)
