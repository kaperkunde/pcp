import { relaySpeech, SPEECH_BODY } from "@/lib/core/voice/speech-relay"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** A self-hosted voice speaks through PCP, one JSON object a line. */
export const POST = voiceRoute(
  { body: SPEECH_BODY },
  async (scope, body, request) =>
    new Response(await relaySpeech(scope, body, request.signal), {
      headers: { "Content-Type": "application/x-ndjson" },
    }),
)
