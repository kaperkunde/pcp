import { watchApprovals } from "@/lib/core/voice/approvals"
import { providerIn } from "@/lib/core/voice/route-params"
import { requestAccess } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** A request for the phone's own access to sessions (contract 6.2). */
export const POST = voiceRoute(
  { limit: { max: 10, windowMs: 60_000 } },
  async (scope, _body, request) => {
    watchApprovals()
    return requestAccess(scope, providerIn(request))
  },
)
