import { line, REPO } from "@/lib/core/voice/ids"
import { fieldIn, providerIdOf } from "@/lib/core/voice/route-params"
import { sessionReadiness } from "@/lib/core/voice/session-providers"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Whether a session on `?repo=` (and `branch`, `environment_id`), or without
 * one, can start there, asked before a new session or a switch to one. It starts nothing.
 */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope, _body, request, params) => {
    const provider = providerIdOf(params.provider_id)

    return sessionReadiness(scope, provider, {
      repo: fieldIn(request, "repo", REPO),
      branch: fieldIn(request, "branch", line(200)),
      environmentId: fieldIn(request, "environment_id", line(200)),
    })
  },
)
