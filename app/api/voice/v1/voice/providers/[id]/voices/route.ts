import { VOICE_LIST_RATE } from "@/lib/core/voice/limits"
import { listVoices } from "@/lib/core/voice/voices"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const GET = voiceRoute(
  { limit: VOICE_LIST_RATE },
  (scope, _body, _request, { id }) => listVoices(scope, id!),
)
