import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { deleteConversations } from "@/lib/core/voice/delete"
import { PROVIDER_ID, SESSION_ID, VOICE_ID } from "@/lib/core/voice/ids"
import {
  DELETE_RATE,
  MAX_CONVERSATION_SESSIONS,
  MAX_DELETE_CONVERSATIONS,
} from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const DELETE = z.object({
  conversations: z
    .array(
      z.object({
        voice_id: z.string().regex(VOICE_ID),
        session_id: SESSION_ID.nullable(),
        // Left out by an app that knows of one sessions service.
        provider: PROVIDER_ID.nullish(),
        // Left out by an app that cannot join or switch: every session the
        // conversation was at, `joined` for one that was there before it.
        sessions: z
          .array(
            z.object({
              session_id: SESSION_ID,
              provider: PROVIDER_ID.nullable().default(null),
              joined: z.boolean().default(false),
            }),
          )
          .max(MAX_CONVERSATION_SESSIONS)
          .optional(),
      }),
    )
    .min(1)
    .max(MAX_DELETE_CONVERSATIONS),
})

/**
 * Deletes one or several voice conversations for good, each with the sessions
 * it started, never one it only joined: what became of that, and what is left, is in the answer.
 */
export const POST = voiceRoute(
  { body: DELETE, limit: DELETE_RATE },
  (scope, body) => {
    watchApprovals()
    return deleteConversations(scope, body.conversations)
  },
)
