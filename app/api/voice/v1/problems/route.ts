import { MAX_PROBLEM_BODY_BYTES, PROBLEM_RATE } from "@/lib/core/voice/limits"
import {
  PROBLEM_BODY,
  problemSendKey,
  reportFromPhone,
} from "@/lib/core/voice/problems"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** A problem the owner reports in the app, with its log files. */
export const POST = voiceRoute(
  {
    body: PROBLEM_BODY,
    limit: PROBLEM_RATE,
    maxBytes: MAX_PROBLEM_BODY_BYTES,
  },
  async (scope, body, request) =>
    Response.json(
      await reportFromPhone(
        scope,
        body,
        problemSendKey(request.headers.get("idempotency-key")),
      ),
      { status: 201 },
    ),
)
