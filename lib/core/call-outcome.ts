import type { CallToolResult } from "@modelcontextprotocol/server"

/**
 * How a call the owner allowed is worded for the assistant once it ran
 * (#160): "allowed and ran" must not read as success when the tool's answer
 * says it failed. Only two things are looked at, nothing else is guessed:
 * the answer's `isError`, and an answer that is a JSON object (its
 * structured content, or a text that is JSON as a whole) with `success` or
 * `ok` set to false.
 */

/** Starts the stored outcome of an allowed call whose answer was an error. */
export const RAN_FAILED_LEAD =
  "The owner allowed it and it ran, but it failed: the tool answered with an error."

/** Starts the stored outcome of an allowed call that reports its own failure. */
export const RAN_REPORTS_FAILURE_LEAD =
  "The owner allowed it. It ran, and its answer reports a failure"

const MAX_MESSAGE_CHARS = 500

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The answer's object: its structured content, else a text that is one. */
function answerObject(result: CallToolResult): Record<string, unknown> | null {
  if (isObject(result.structuredContent)) {
    return result.structuredContent
  }

  for (const part of result.content ?? []) {
    if (part.type !== "text") {
      continue
    }

    try {
      const parsed: unknown = JSON.parse(part.text)

      if (isObject(parsed)) {
        return parsed
      }
    } catch {
      // Not JSON as a whole.
    }
  }

  return null
}

/**
 * The line that goes in front of an allowed call's stored outcome when it
 * ran, or null when there is nothing to add (it went through).
 */
export function ranOutcomeLead(result: CallToolResult): string | null {
  if (result.isError === true) {
    return RAN_FAILED_LEAD
  }

  const answer = answerObject(result)

  if (!answer || (answer.success !== false && answer.ok !== false)) {
    return null
  }

  const message =
    typeof answer.message === "string" ? answer.message.trim() : ""

  return `${RAN_REPORTS_FAILURE_LEAD}${
    message
      ? `: ${message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message}`
      : "."
  }`
}

/** Whether a stored outcome already says how the call ran (ranOutcomeLead). */
export function hasRanLead(outcome: string | null): boolean {
  return (
    outcome !== null &&
    (outcome.startsWith(RAN_FAILED_LEAD) ||
      outcome.startsWith(RAN_REPORTS_FAILURE_LEAD))
  )
}
