import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { line } from "@/lib/core/voice/ids"
import { providerIn, sessionIdOf } from "@/lib/core/voice/route-params"
import { renameSession } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const RENAME = z.object({ title: line(200) })

/** The owner gives a session another title, from the app's list of them. */
export const POST = voiceRoute(
  { body: RENAME, limit: { max: 30, windowMs: 60_000 } },
  async (scope, body, request, params) => {
    watchApprovals()
    await renameSession(
      scope,
      sessionIdOf(params.session_id),
      body.title,
      providerIn(request) ?? undefined,
    )
  },
)
