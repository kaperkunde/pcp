import { sessionsSetup } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** What is set up for Claude sessions (contract 6.1). */
export const GET = voiceRoute({}, (scope) => sessionsSetup(scope))
