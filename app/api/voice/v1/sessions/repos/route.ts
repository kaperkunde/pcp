import { providerIn } from "@/lib/core/voice/route-params"
import { recentRepos } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The repositories of the recent sessions (contract 6.3). */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope, _body, request) => recentRepos(scope, providerIn(request)),
)
