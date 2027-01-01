import type { CallToolResult } from "@modelcontextprotocol/server"

import { isPcpError, type PcpErrorCode } from "../errors"
import {
  ERROR_META_KEY,
  errorCodeOf,
  NEEDS_OWNER,
  type NeedsOwner,
  type Outcome,
} from "../tools/outcome"

/**
 * What the voice app's API answers when it did not do what it was asked:
 * `{"error": {"code", "message", …}}` with the status of the code. The app
 * shows its own words by the code; the message is PCP's, for a log.
 */

export const VOICE_ERROR_STATUS = {
  validation: 400,
  unauthorized: 401,
  not_voice_device: 403,
  keys_not_shared: 403,
  needs_owner: 403,
  blocked: 403,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  setup_required: 409,
  takes_no_messages: 409,
  too_large: 413,
  protocol_unsupported: 426,
  paced: 429,
  internal: 500,
  upstream: 502,
  timeout: 504,
} as const

export type VoiceErrorCode = keyof typeof VOICE_ERROR_STATUS

export class VoiceError extends Error {
  readonly code: VoiceErrorCode
  /** More fields of the answer: `url`, `retry_after_ms`, `setup`, … */
  readonly extra: object
  /** The code the tool's own service gave, for PCP alone: never answered. */
  readonly serviceCode: string | undefined

  constructor(
    code: VoiceErrorCode,
    message: string,
    extra: object = {},
    serviceCode?: string,
  ) {
    super(message)
    this.name = "VoiceError"
    this.code = code
    this.extra = extra
    this.serviceCode = serviceCode
  }

  get status(): number {
    return VOICE_ERROR_STATUS[this.code]
  }

  toJSON() {
    return {
      error: { ...this.extra, code: this.code, message: this.message },
    }
  }
}

/** The owner has to set something up first: Settings → Voice unless said. */
export function voiceSetupNeeded(
  publicUrl: string,
  message: string,
  { path, label } = { path: "/settings/voice", label: "Open Voice in PCP" },
): VoiceError {
  return new VoiceError("needs_owner", message, {
    url: `${publicUrl.replace(/\/+$/, "")}${path}`,
    label,
    request_id: null,
    kind: "setup",
  })
}

const FROM_PCP: Record<PcpErrorCode, VoiceErrorCode> = {
  validation: "validation",
  not_found: "not_found",
  conflict: "conflict",
  state: "conflict",
  forbidden: "forbidden",
  unauthorized: "upstream",
  upstream: "upstream",
}

/** PCP's own refusals in the API's codes; null for a fault. */
export function asVoiceError(error: unknown): VoiceError | null {
  if (error instanceof VoiceError) {
    return error
  }

  return isPcpError(error)
    ? new VoiceError(FROM_PCP[error.code], error.message)
    : null
}

/**
 * What a tool run as the phone's token came to: its answer as an object, or
 * the VoiceError that says why there is none.
 */
export function fromOutcome(outcome: Outcome): never | object {
  switch (outcome.type) {
    case "ok":
      return asObject(outcome.value)
    case "needs_owner":
      throw ownerError(outcome.owner as NeedsOwner)
    case "error":
      throw toolFailure(outcome.message, outcome.code)
    case "result":
      return fromResult(outcome.result)
  }
}

function fromResult(result: CallToolResult): object {
  const owner = NEEDS_OWNER.safeParse(result.structuredContent)

  if (owner.success) {
    throw ownerError(owner.data)
  }

  const text = result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")

  if (result.isError) {
    const error = result._meta?.[ERROR_META_KEY] as
      { retryAfterMs?: unknown } | undefined
    throw toolFailure(
      text || "The tool failed.",
      errorCodeOf(result),
      typeof error?.retryAfterMs === "number" ? error.retryAfterMs : undefined,
    )
  }

  if (result.structuredContent) {
    return result.structuredContent as object
  }

  try {
    return asObject(JSON.parse(text))
  } catch {
    return { text }
  }
}

function asObject(value: unknown): object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : { value }
}

function ownerError(owner: NeedsOwner): VoiceError {
  return new VoiceError("needs_owner", owner.message ?? owner.label, {
    url: owner.url,
    label: owner.label,
    request_id: owner.request ?? null,
    kind:
      owner.reason === "connect" || owner.reason === "signin"
        ? "sign_in"
        : owner.reason === "setup"
          ? "setup"
          : "permission",
  })
}

function toolFailure(
  message: string,
  code: string | undefined,
  retryAfterMs?: number,
): VoiceError {
  switch (code) {
    case "forbidden":
    case "pass_only":
      return new VoiceError("blocked", message)
    case "validation":
    case "invalid_arguments":
      return new VoiceError("validation", message)
    case "not_found":
      return new VoiceError("not_found", message)
    case "conflict":
    case "state":
    case "duplicate_call":
      return new VoiceError("conflict", message)
    case "paced":
    case "rate_limited":
    case "browser_busy":
      return new VoiceError("paced", message, {
        retry_after_ms: retryAfterMs ?? 5_000,
      })
    case "timeout":
      return new VoiceError("timeout", message)
    case "internal":
      return new VoiceError("internal", message)
    default:
      return new VoiceError("upstream", message, {}, code)
  }
}
