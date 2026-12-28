import { voiceKeyForDevice } from "@/lib/core/upstream"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * The one answer of PCP's that holds a secret's value: a voice provider's
 * key, to a phone the owner shares it with. Every check is in
 * voiceKeyForDevice, the hourly limit included.
 */
export const POST = voiceRoute({}, (scope, _body, _request, { id }) =>
  voiceKeyForDevice(scope, id!),
)
