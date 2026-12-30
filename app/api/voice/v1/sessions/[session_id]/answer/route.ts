import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { providerIn, sessionIdOf } from "@/lib/core/voice/route-params"
import { answerQuestion } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const ANSWER = z.object({
  question_id: z.string().min(1).max(256),
  answers: z
    .array(
      z.object({
        labels: z.array(z.string().min(1).max(4000)).max(20),
        text: z.string().max(8000).nullable(),
      }),
    )
    .min(1)
    .max(20),
})

/** The owner's answer to a session's questions (contract 6.6). */
export const POST = voiceRoute(
  { body: ANSWER, limit: { max: 30, windowMs: 60_000 } },
  async (scope, body, request, params) => {
    watchApprovals()
    await answerQuestion(
      scope,
      sessionIdOf(params.session_id),
      body,
      providerIn(request) ?? undefined,
    )
  },
)
