import { ANNOUNCEMENT, announceDevice } from "@/lib/core/voice/device/server"
import { ANNOUNCE_RATE } from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The phone says what it is and which of its tools it offers. */
export const PUT = voiceRoute(
  { body: ANNOUNCEMENT, limit: ANNOUNCE_RATE },
  announceDevice,
)
