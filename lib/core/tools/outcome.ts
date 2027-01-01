import {
  errorCodeOf as kitErrorCodeOf,
  errorOutcome as kitErrorOutcome,
  metaKeys,
  needsOwner as kitNeedsOwner,
  needsOwnerSchema,
  toCallToolResult as kitToCallToolResult,
  toolError as kitToolError,
  type Outcome,
  type ResultOptions,
} from "@kaperkunde/mcp"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { z } from "zod"

import {
  NotInEditionError,
  notInEditionMessage,
  type Feature,
} from "../edition"
import {
  isPcpError,
  PassOnlyError,
  RateLimitedError,
  type PcpError,
  type PcpErrorCode,
} from "../errors"

/**
 * What a tool's run comes to, before it is an MCP result: @kaperkunde/mcp's
 * outcomes, with what is PCP's own. Every tool PCP exposes answers one of
 * these ways, mapped to a result in one place (toCallToolResult):
 *
 * - ok(value): it did what it was asked. A tool that declares an output
 *   schema gets `value` as structuredContent, with its JSON as the text; a
 *   tool that answers in prose passes the text as the value.
 * - toolError(message, { code, hint }): it did not, and says why. Sent with
 *   isError, the message (and the hint after it) as the text and the code
 *   in `_meta["gg.pcp/error"]`, so a PcpError's code is never lost. An
 *   assistant reads it and tries again; a protocol error is only for an
 *   unknown tool or a malformed request, which the SDK answers.
 * - needsOwner(owner, text): it waits for the owner: a permission request,
 *   a server to connect, files to upload, something to set up first (a
 *   capability with no provider, capabilities/), or an account a service
 *   signs in to (services/signin.ts). The text ends with the
 *   link the assistant hands over, a markdown link labelled with `label`
 *   (owner-link.ts linkLastText); structuredContent carries the same as
 *   NEEDS_OWNER, on every tool, declared in the output schema of the tools
 *   that have one.
 * - passOn(result): an answer made elsewhere (an upstream tool's, a
 *   permission request's), passed on as it is. A permission request in it
 *   is recognised by its link and marked as needsOwner's are (serve.ts).
 *
 * What is PCP's here: its meta keys ("gg.pcp"), its error codes, its
 * reasons and links for the owner, and that a PcpError is a refusal in its
 * own words while anything else thrown is PCP's fault.
 */

export { jsonText, ok, passOn, withLead, type Outcome } from "@kaperkunde/mcp"

/** Why a tool did not do what it was asked, for a client to act on. */
export type ToolErrorCode =
  | PcpErrorCode
  /** The arguments do not fit the tool's input schema; nothing ran. */
  | "invalid_arguments"
  /**
   * Too many calls of this kind in a short time; nothing ran.
   * `retryAfterMs` says when to try again (lib/core/call-limit.ts).
   */
  | "rate_limited"
  /**
   * The place the call goes to takes no more calls just now: its pace, its
   * limits, or it is cooling down after asking PCP to slow down
   * (lib/core/pacing/, lib/core/gate/). Nothing was sent; `retryAfterMs`
   * says when to try again.
   */
  | "paced"
  /**
   * The call took longer than its timeout and was answered without waiting
   * further (the browser's timeout_ms); the message names the step and
   * whether what it was asked may have happened.
   */
  | "timeout"
  /**
   * The browser's tab (or the browser) has more work waiting than the call
   * would wait for; nothing ran. `retryAfterMs` says when to try again
   * (family.ts familyError).
   */
  | "browser_busy"
  /**
   * The same Write or Destructive call was made a little while ago, so it
   * was not run again (lib/core/calls/guard.ts); the message says how that
   * one went and how to repeat it on purpose.
   */
  | "duplicate_call"
  /**
   * The kept result holds a part the assistant named in keep (#149): PCP
   * puts it in a tool's arguments and never reads it out (read_result,
   * pcp.read, view_image, a link, a capability's input).
   */
  | "pass_only"
  /**
   * The owner's phone is not in a call, so its own tools cannot run now
   * (lib/core/voice/device/); nothing ran.
   */
  | "device_offline"
  /**
   * This PCP's edition does not have what the call needs (a hosted PCP
   * without the browser, say; lib/core/edition.ts); nothing ran, and asking
   * again will not change it.
   */
  | "not_in_edition"
  /** A fault in PCP itself. */
  | "internal"

/** Where PCP's results keep their code and their notes, in `_meta`. */
export const PCP_META = metaKeys("gg.pcp")

/** Where a failed result's code and hint are, in its `_meta`. */
export const ERROR_META_KEY = PCP_META.error

/**
 * Where a structured answer's notes (a renamed argument) are, in its
 * `_meta`, beside their own text blocks: the output schema is closed.
 */
export const NOTES_META_KEY = PCP_META.notes

/**
 * What errorOutcome says of a fault of PCP's; the error stays on the server.
 * A served tool's fault also has its kind and a reference (serve.ts,
 * internal-fault.ts).
 */
export const INTERNAL_MESSAGE = "Something went wrong inside PCP."

/** A server as check_server and a connect link describe it. */
export const SERVER_STATE = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  connected: z.boolean(),
  status: z.string(),
  toolCount: z.number(),
  /**
   * Set while the server is cooling down after asking PCP to slow down
   * (lib/core/gate/): why, since and until when (ISO times), and how long
   * from now; calls to it are refused until then.
   */
  cooling: z
    .object({
      reason: z.string(),
      since: z.string(),
      until: z.string(),
      retryAfterMs: z.number(),
    })
    .nullable()
    .optional(),
  /**
   * Set while PCP sends the server its calls slower, as it asked (an
   * answer marked throttled) or as its answers came slower than usual:
   * why, since when, and the spacing and time limit now. Its calls still
   * go, one at a time.
   */
  pacing: z
    .object({
      reason: z.string(),
      since: z.string(),
      min_interval_ms: z.number(),
      timeout_ms: z.number(),
    })
    .nullable()
    .optional(),
})

export type ServerState = z.infer<typeof SERVER_STATE>

/** The links that connect a server: its page, and the sign-in it starts. */
export const CONNECT_LINKS = z.object({
  serverId: z.string(),
  slug: z.string(),
  name: z.string(),
  /** PCP's OAuth start route, which Connect on the server's page opens. */
  startUrl: z.string(),
  /** The server's page in PCP: Connect, or what to set up first. */
  pageUrl: z.string(),
  /** Why the last sign-in failed, when one did. */
  lastFailure: z.string().optional(),
})

export type ConnectLinks = z.infer<typeof CONNECT_LINKS>

/**
 * A service's account to sign in to (reason "signin", services/signin.ts):
 * the server whose tools need it, and PCP's sign-in page for it.
 */
export const SIGNIN_LINKS = z.object({
  serverId: z.string(),
  slug: z.string(),
  name: z.string(),
  /** PCP's sign-in page for it: the owner pastes the provider's code there. */
  pageUrl: z.string(),
})

/**
 * A call that waits for the owner, as structuredContent: the link to hand
 * over and what it is for. `url` is the page the owner opens: signed in to
 * PCP, but for an upload link's, which the link alone opens. A permission
 * request names its id (`request`), for check_permission; a server to
 * connect names its links, for check_server; an upload link
 * (create_upload_link) its id, for check_upload; something to set up
 * (reason "setup") the capability it is for, whose tool to call again once
 * the owner has; an account to sign in to (reason "signin") its server,
 * for check_server; a report about PCP (reason "report") nothing more:
 * report_problem with the same arguments says what came of it.
 */
export const NEEDS_OWNER = needsOwnerSchema({
  reason: z.enum([
    "permission",
    "connect",
    "upload",
    "setup",
    "signin",
    "report",
  ]),
  connect: CONNECT_LINKS.optional(),
  signin: SIGNIN_LINKS.optional(),
  server: SERVER_STATE.optional(),
  /**
   * What the owner sets up (reason "setup"): a capability's id
   * (capabilities/list.ts), whose tool to call again afterwards.
   */
  capability: z.string().optional(),
  /** The upload link's id, for check_upload, and until when it takes files. */
  upload: z
    .object({ id: z.string(), maxFiles: z.number(), until: z.string() })
    .optional(),
})

export type NeedsOwner = z.infer<typeof NEEDS_OWNER>

/** It did not, and says why; nothing it was asked to do happened. */
export function toolError(
  message: string,
  options: { code?: ToolErrorCode; hint?: string; logAs?: string } = {},
): Outcome {
  return kitToolError(message, options)
}

/**
 * A feature this PCP's edition does not have (lib/core/edition.ts): the
 * tool error with the code `not_in_edition`.
 */
export function notInEdition(feature: Feature): Outcome {
  return toolError(notInEditionMessage(feature), { code: "not_in_edition" })
}

/** It waits for the owner; `text` ends with the link to hand over. */
export function needsOwner(owner: NeedsOwner, text: string): Outcome {
  return kitNeedsOwner(owner, text)
}

/** A thrown PcpError as PCP's own words and code; undefined for a fault. */
export function expectedPcpError(
  error: unknown,
): { message: string; code: ToolErrorCode } | undefined {
  return isPcpError(error)
    ? { message: error.message, code: pcpErrorCode(error) }
    : undefined
}

/**
 * A PcpError's tool error code: its own, or the narrower one a subclass
 * stands for (a pass-only result, a feature not in this edition, too many
 * calls).
 */
export function pcpErrorCode(error: PcpError): ToolErrorCode {
  if (error instanceof PassOnlyError) {
    return "pass_only"
  }

  if (error instanceof NotInEditionError) {
    return "not_in_edition"
  }

  if (error instanceof RateLimitedError) {
    return "rate_limited"
  }

  return error.code
}

/** A failed result with when to try again, beside its code. */
export function withRetryAfter(
  result: CallToolResult,
  retryAfterMs: number,
): CallToolResult {
  const error = result._meta?.[ERROR_META_KEY] as
    Record<string, unknown> | undefined

  return {
    ...result,
    _meta: {
      ...result._meta,
      [ERROR_META_KEY]: {
        ...error,
        retryAfterMs: Math.max(0, Math.round(retryAfterMs)),
      },
    },
  }
}

/** What a thrown error comes to: a PcpError's own words, or PCP's fault. */
export function errorOutcome(error: unknown): Outcome {
  return kitErrorOutcome(error, {
    expectedError: expectedPcpError,
    internalMessage: INTERNAL_MESSAGE,
  })
}

/**
 * The MCP result for an outcome, with PCP's meta keys. `structured` says
 * the tool declares an output schema: its ok values are structuredContent,
 * with their JSON as text. `notes` go first, each a text of its own (a
 * renamed argument).
 */
export function toCallToolResult(
  outcome: Outcome,
  options: Omit<ResultOptions, "meta"> = {},
): CallToolResult {
  return kitToCallToolResult(outcome, { ...options, meta: PCP_META })
}

/** The error code a result carries, when PCP wrote it. */
export function errorCodeOf(result: CallToolResult): ToolErrorCode | undefined {
  return kitErrorCodeOf(result, PCP_META) as ToolErrorCode | undefined
}
