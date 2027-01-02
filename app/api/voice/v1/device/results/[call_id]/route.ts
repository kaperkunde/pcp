import { z } from "zod"

import { VoiceError } from "@/lib/core/voice/errors"
import { CALL_ID } from "@/lib/core/voice/ids"
import {
  DEVICE_ERROR_CODES,
  deviceResultBytes,
  settleDeviceCall,
} from "@/lib/core/voice/link"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const ANSWER = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.record(z.string(), z.unknown()) }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: z.enum(DEVICE_ERROR_CODES), message: z.string() }),
  }),
])

/** The phone's answer to a call of one of its tools (voice/link.ts). */
export const POST = voiceRoute(
  {
    body: ANSWER,
    maxBytes: (scope, { call_id: callId }) =>
      deviceResultBytes(scope.vaultId, scope.tokenId, callId),
  },
  async (scope, answer, _request, { call_id: callId }) => {
    if (
      !CALL_ID.test(callId) ||
      !settleDeviceCall(scope.vaultId, scope.tokenId, callId, answer)
    ) {
      throw new VoiceError("not_found", "No such call waits for this phone.")
    }
  },
)
