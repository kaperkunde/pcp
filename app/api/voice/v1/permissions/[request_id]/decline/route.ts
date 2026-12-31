import { watchApprovals } from "@/lib/core/voice/approvals"
import { declineFromPhone } from "@/lib/core/voice/decline"
import { DECLINE_RATE } from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The owner's no to a permission request, from a tap; never a yes. */
export const POST = voiceRoute(
  { limit: DECLINE_RATE },
  async (scope, _body, _request, params) => {
    watchApprovals()
    await declineFromPhone(scope, params.request_id)
  },
)
