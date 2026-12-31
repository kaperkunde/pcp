import { randomBytes } from "node:crypto"

/**
 * A fault in PCP itself (anything thrown that is no PcpError), as an answer
 * may tell of it: what kind it was, from a closed list, and a reference that
 * is also in PCP's server log beside the error. The error's own words never
 * leave the log: they can hold a path, an address or a value.
 */

/** Each kind of fault, as the end of "Something went wrong inside PCP: …". */
export const FAULT_REASONS = {
  disk_full: "its disk is full",
  file_access: "it was refused access to a file",
  database_busy: "its database was busy, which usually passes",
  database: "its database failed",
  connection: "a connection it needed failed",
  timeout: "a step took too long",
  answer_shape: "its answer did not have the shape this tool declares",
  unexpected: "an unexpected error",
} as const

export type FaultReason = keyof typeof FAULT_REASONS

export type InternalFault = {
  reason: FaultReason
  /** Random, so it says nothing by itself: it finds the log's line. */
  reference: string
  /** For the assistant and the owner: safe to show, store and report. */
  message: string
}

/** What an error's codes say, the first that fits: the narrowest go first. */
const BY_CODE: ReadonlyArray<[RegExp, FaultReason]> = [
  [/^(SQLITE_FULL|ENOSPC|EDQUOT)/, "disk_full"],
  [/^(SQLITE_READONLY|SQLITE_CANTOPEN|EACCES|EPERM|EROFS)/, "file_access"],
  // Prisma's: P1008 is SQLite's busy timeout, P2024 and P2028 a turn on the
  // connection that did not come, or a transaction that ran out of time.
  [/^(SQLITE_BUSY|SQLITE_LOCKED|P1008$|P2024$|P2028$)/, "database_busy"],
  [/^(SQLITE_|P\d{4}$)/, "database"],
  [
    /^(ECONN|ENOTFOUND|EAI_|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET)/,
    "connection",
  ],
  [/^(ETIMEDOUT|UND_ERR_\w*TIMEOUT|TimeoutError$)/, "timeout"],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

/** The codes of an error and of what caused it, Prisma's driver included. */
function codesOf(error: unknown): string[] {
  const codes: string[] = []
  let next: unknown = error

  // Bounded, for a cause that names itself.
  for (let depth = 0; depth < 6 && isRecord(next); depth++) {
    for (const code of [next.code, next.originalCode, next.name]) {
      if (typeof code === "string") {
        codes.push(code)
      }
    }

    next =
      next.cause ??
      (isRecord(next.meta) ? next.meta.driverAdapterError : undefined)
  }

  return codes
}

export function faultReason(error: unknown): FaultReason {
  const codes = codesOf(error)

  return (
    BY_CODE.find(([pattern]) =>
      codes.some((code) => pattern.test(code)),
    )?.[1] ?? "unexpected"
  )
}

/**
 * A fault to answer with. Whoever makes one writes `reference` and `reason`
 * to the server log with the error, or the reference leads nowhere.
 */
export function internalFault(
  error: unknown,
  reason: FaultReason = faultReason(error),
): InternalFault {
  // A letter first and no long run of digits: a report's scrubbing
  // (support/scrub.ts) takes it for neither a phone number nor a secret.
  const reference = `err-${randomBytes(4).toString("hex")}`

  return {
    reason,
    reference,
    message: `Something went wrong inside PCP: ${FAULT_REASONS[reason]}. Reference ${reference}, also in PCP's server log.`,
  }
}
