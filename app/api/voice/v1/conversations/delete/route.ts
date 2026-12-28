import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { deleteConversations } from "@/lib/core/voice/delete"
import { VOICE_ID } from "@/lib/core/voice/ids"
import { DELETE_RATE, MAX_DELETE_CONVERSATIONS } from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const DELETE = z.object({
  conversations: z
    .array(
      z.object({
        voice_id: z.string().regex(VOICE_ID),
        session_id: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,200}$/)
          .nullable(),
      }),
    )
    .min(1)
    .max(MAX_DELETE_CONVERSATIONS),
})

/**
 * Deletes one or several voice conversations for good, each with the session
 * behind it: what became of that, and what is left, is in the answer.
 */
export const POST = voiceRoute(
  { body: DELETE, limit: DELETE_RATE },
  (scope, body) => {
    watchApprovals()
    return deleteConversations(scope, body.conversations)
  },
)
