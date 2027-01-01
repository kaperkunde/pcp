import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { approveWithKnock } from "@/lib/core/voice/knock"
import { KNOCK_RATE } from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The owner's yes to the request a trusted phone just read out, by a knock. */
export const POST = voiceRoute(
  {
    body: z.object({
      revision: z.string().min(1).max(200),
      signature: z.string().min(1).max(200),
    }),
    limit: KNOCK_RATE,
  },
  async (scope, knock, _request, params) => {
    watchApprovals()
    await approveWithKnock(scope, params.request_id, knock)
  },
)
