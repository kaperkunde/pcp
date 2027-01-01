import { z } from "zod"

import { vaultOwnerFacts } from "../repos/share-review"
import { readSupportConfig } from "../support/config"
import { handOver, sendsBy } from "../support/reports"
import { scrubReport } from "../support/scrub"
import { SupportError } from "../support/send"
import type { VoiceScope } from "./device-token"
import { VoiceError, voiceSetupNeeded } from "./errors"
import {
  MAX_PROBLEM_CHARS,
  MAX_PROBLEM_LOG_BYTES,
  MAX_PROBLEM_LOG_NAME_CHARS,
  MAX_PROBLEM_LOGS,
  MIN_PROBLEM_CHARS,
  PROBLEM_SEND_TIMEOUT_MS,
} from "./limits"

/**
 * A problem the owner reports in the voice app, which holds no key of the
 * support system: PCP passes it on at once, by the Support page's setting.
 * They read all of it on the phone and pressed Send there, so nothing waits
 * for a second press, and nothing of it is stored or logged.
 */

export const PROBLEM_BODY = z.object({
  text: z.string().trim().min(MIN_PROBLEM_CHARS).max(MAX_PROBLEM_CHARS),
  logs: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(MAX_PROBLEM_LOG_NAME_CHARS),
        text: z.string(),
      }),
    )
    .max(MAX_PROBLEM_LOGS)
    .refine(
      (logs) =>
        logs.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) <=
        MAX_PROBLEM_LOG_BYTES,
      `The log files are over ${MAX_PROBLEM_LOG_BYTES} bytes together.`,
    )
    .optional(),
})

/** The `Idempotency-Key` header: the same on every try of one report. */
export function problemSendKey(header: string | null): string {
  const key = z.uuid().safeParse(header)

  if (!key.success) {
    throw new VoiceError("validation", "Send Idempotency-Key with a UUID.", {
      field: "Idempotency-Key",
    })
  }

  return key.data
}

export async function reportFromPhone(
  { ctx, publicUrl }: VoiceScope,
  { text, logs }: z.infer<typeof PROBLEM_BODY>,
  sendKey: string,
): Promise<{ outcome: "received" | "confirm_email" }> {
  const setup = (message: string) =>
    voiceSetupNeeded(publicUrl, message, {
      path: "/support",
      label: "Open Support in PCP",
    })
  const config = await readSupportConfig(ctx)

  if (!config.on) {
    throw setup("Reporting problems is switched off in this PCP.")
  }

  if (!sendsBy(config)) {
    throw setup("PCP cannot send reports to the support page that is set.")
  }

  const scrubbed = scrubReport(text, {
    facts: await vaultOwnerFacts(ctx, { publicUrl }),
    max: MAX_PROBLEM_CHARS,
  })

  try {
    const { confirm } = await handOver(
      ctx,
      config,
      { text: scrubbed.text, logs, email: config.email ?? "", vouched: true },
      sendKey,
      PROBLEM_SEND_TIMEOUT_MS,
    )
    return { outcome: confirm === "arrives" ? "confirm_email" : "received" }
  } catch (error) {
    if (!(error instanceof SupportError)) throw error
    if (error.reason === "setup") throw setup(error.message)
    throw new VoiceError(
      error.reason === "timeout" ? "timeout" : "upstream",
      error.message,
    )
  }
}
