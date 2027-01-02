import { TUNING_RATE } from "@/lib/core/voice/limits"
import {
  announceTuning,
  forPhone,
  PHONE_TUNING_BODY,
} from "@/lib/core/voice/tuning"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The values the app goes by; answers with those the owner set. */
export const PUT = voiceRoute(
  { body: PHONE_TUNING_BODY, limit: TUNING_RATE },
  async (scope, body) => forPhone(await announceTuning(scope.ctx, body)),
)
