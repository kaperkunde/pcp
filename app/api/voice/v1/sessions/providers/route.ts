import { sessionProviders } from "@/lib/core/voice/session-providers"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The sessions services this phone reaches: how ready, and what they offer. */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope) => sessionProviders(scope),
)
