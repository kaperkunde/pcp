import { deviceSummary } from "@/lib/core/voice/device/server"
import { voiceFileBytes } from "@/lib/core/voice/files"
import {
  MAX_HOLD_SECONDS,
  MAX_SAY_CHARS,
  MAX_TURN_CHARS,
  STREAM_HEARTBEAT_MS,
  VOICE_MIN_PROTOCOL,
  VOICE_PROTOCOL,
} from "@/lib/core/voice/limits"
import { readKnock } from "@/lib/core/voice/knock-trust"
import { sessionsSetup } from "@/lib/core/voice/sessions"
import { voiceSummary } from "@/lib/core/voice/setup"
import { PCP_VERSION } from "@/lib/core/version"
import { readLineSettings } from "@/lib/core/voice/line-config"
import { forPhone, readTuning } from "@/lib/core/voice/tuning"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** What the app asks first: who it is to PCP, and what is set up. */
export const GET = voiceRoute({}, async (scope) => {
  const [server, sessions, voice, fileBytes, knock, lines, tuning] =
    await Promise.all([
      deviceSummary(scope),
      sessionsSetup(scope),
      voiceSummary(scope),
      voiceFileBytes(),
      readKnock(scope.ctx, scope.tokenId),
      readLineSettings(scope.ctx),
      readTuning(scope.ctx),
    ])

  return {
    protocol: VOICE_PROTOCOL,
    min_protocol: VOICE_MIN_PROTOCOL,
    pcp_version: PCP_VERSION,
    device: {
      token_id: scope.tokenId,
      token_name: scope.tokenName,
      share_keys: scope.shareKeys,
      knock: knock?.state ?? "off",
      server,
    },
    sessions,
    voice,
    // Who decides about a line that waits, and how certain the phone must be.
    waiting_lines: {
      phone_bar: lines.phoneBar,
      checked: lines.check !== null,
    },
    // Whether calls are measured, and the values of the app's the owner set.
    tuning: forPhone(tuning),
    limits: {
      say_chars: MAX_SAY_CHARS,
      turn_chars: MAX_TURN_CHARS,
      hold_s: MAX_HOLD_SECONDS,
      fallback_s: tuning.pcp.fallbackMs / 1_000,
      heartbeat_s: STREAM_HEARTBEAT_MS / 1_000,
      file_bytes: fileBytes,
    },
  }
})
