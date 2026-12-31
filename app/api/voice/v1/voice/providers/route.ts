import { storeTypedKey, TYPED_KEY_BODY } from "@/lib/core/voice/handoff"
import { TYPED_KEY_RATE } from "@/lib/core/voice/limits"
import { voiceAppOf, wireProvider } from "@/lib/core/voice/setup"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** A key typed in the app: a new secret in PCP, and the provider it is for. */
export const POST = voiceRoute(
  { body: TYPED_KEY_BODY, limit: TYPED_KEY_RATE },
  async (scope, body, request) =>
    Response.json(
      await wireProvider(
        scope,
        await storeTypedKey(scope, body),
        voiceAppOf(request),
      ),
      { status: 201 },
    ),
)
