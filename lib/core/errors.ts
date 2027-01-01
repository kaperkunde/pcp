/**
 * Failures the caller can act on. Server Actions and the gateway turn these
 * into a message for the person or the assistant; anything else is a bug
 * and is logged as one.
 */
export type PcpErrorCode =
  | "validation"
  | "not_found"
  | "conflict"
  | "unauthorized"
  | "forbidden"
  | "upstream"
  | "state"

export class PcpError extends Error {
  readonly code: PcpErrorCode

  constructor(code: PcpErrorCode, message: string) {
    super(message)
    this.name = "PcpError"
    this.code = code
  }
}

/**
 * A kept result that holds a part an assistant named in keep (#149), asked
 * to be read out: PCP only puts it in a tool's arguments. Refused as
 * "forbidden"; the tool error carries the code "pass_only"
 * (tools/outcome.ts).
 */
export class PassOnlyError extends PcpError {
  /** `message`: said otherwise, for a stored file rather than a result (#158). */
  constructor(id: string, message = passOnlyMessage(id)) {
    super("forbidden", message)
    this.name = "PassOnlyError"
  }
}

/** Why a pass-only result is not read out, in the assistant's words. */
export function passOnlyMessage(id: string): string {
  return `This result holds a part keep named; PCP puts it in a tool's arguments as {"$result": "${id}"} and never reads it out.`
}

/**
 * Too many calls of one kind in a short time (call-limit.ts); nothing ran.
 * The tool error carries the code "rate_limited" and `retryAfterMs`
 * (tools/outcome.ts).
 */
export class RateLimitedError extends PcpError {
  /** How long until the limit takes the next call. */
  readonly retryAfterMs: number

  constructor(what: string, retryAfterMs: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
    super(
      "state",
      `That is a lot of ${what} in a short time. Nothing was done; try again in ${seconds} s.`,
    )
    this.name = "RateLimitedError"
    this.retryAfterMs = retryAfterMs
  }
}

export function isPcpError(error: unknown): error is PcpError {
  return error instanceof PcpError
}

export function invalid(message: string): PcpError {
  return new PcpError("validation", message)
}

export function notFound(what: string): PcpError {
  return new PcpError("not_found", `${what} was not found.`)
}
