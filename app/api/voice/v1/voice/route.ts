import { voiceAppOf, voiceSetup } from "@/lib/core/voice/setup"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The owner's voice providers, what each can do, and what else could speak. */
export const GET = voiceRoute({}, (scope, _body, request) =>
  voiceSetup(scope, voiceAppOf(request)),
)
