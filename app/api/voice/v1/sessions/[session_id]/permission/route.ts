import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { sessionIdOf } from "@/lib/core/voice/route-params"
import { answerPermissionPrompt } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const DECISION = z.object({
  permission_id: z.string().min(1).max(256),
  allow: z.boolean(),
})

/** A session's permission prompt answered from a tap (contract 6.7). */
export const POST = voiceRoute(
  { body: DECISION, limit: { max: 30, windowMs: 60_000 } },
  async (scope, body, _request, params) => {
    watchApprovals()
    await answerPermissionPrompt(scope, sessionIdOf(params.session_id), body)
  },
)
