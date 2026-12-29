import { providerIn } from "@/lib/core/voice/route-params"
import { sessionsSetup } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** What is set up for sessions (contract 6.1), at `?provider=` or the default. */
export const GET = voiceRoute({}, (scope, _body, request) =>
  sessionsSetup(scope, providerIn(request)),
)
