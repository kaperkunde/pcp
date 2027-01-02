import {
  KEPT_RESULT_PLACEHOLDER,
  ownerLinkIn,
  sameJson,
  serveTool as kitServeTool,
  type CallLine as KitCallLine,
  type ServeEvent,
  type ServeOptions,
} from "@kaperkunde/mcp"
import type {
  CallToolResult,
  McpServer,
  ServerContext,
} from "@modelcontextprotocol/server"

import { RateLimitedError } from "../errors"
import { internalFault, type InternalFault } from "../internal-fault"
import { whyOf, withWhy } from "../ask-why"
import { withLogNote, type LogNote } from "../request-log"
import { publishedSchema, type Tool } from "./define"
import { withoutDropped, type DroppedArguments } from "./dropped"
import {
  expectedPcpError,
  NOTES_META_KEY,
  PCP_META,
  toCallToolResult,
  withRetryAfter,
  toolError,
  type NeedsOwner,
} from "./outcome"
import { validate } from "./validate"

/**
 * How a call of a tool defined with defineTool runs is @kaperkunde/mcp's
 * serveTool: old names renamed, the arguments checked, the run, its outcome
 * mapped to a result and checked against the output the tool declares, and
 * its line in the request log. What PCP adds:
 *
 * - its meta keys, its words for a fault (its kind and a reference that is
 *   in the server log too, internal-fault.ts), and a PcpError as a refusal
 *   in its own words;
 * - a kept result's handle standing for a string in the arguments;
 * - its permission links recognised in an answer passed on, and marked as
 *   needsOwner's are (permissionLinkIn);
 * - the request log's note for the call (withLogNote: an ask, a secret
 *   typed);
 * - a lead in front of the answer once it is made (what the session has
 *   not heard of yet: the owner's answers to its requests), which the
 *   package has no hook for.
 */

export {
  ARGUMENTS_DID_NOT_FIT,
  fitForClients,
  TOOL_REPORTED_ERROR,
} from "@kaperkunde/mcp"

/** The few words of a permission request's link. */
export const PERMISSION_LINK_LABEL = "Answer the request in PCP"

export type CallLine = KitCallLine<LogNote>

export type ServeHooks = {
  /** PCP's address, to know its permission links by. */
  publicUrl: string
  /** Writes the call's line in the request log. */
  log: (line: CallLine) => void
  /**
   * A text to put in front of the answer, after the tool ran (what the
   * session has not heard of yet: the owner's answers to its requests);
   * null for none. Its failure costs the answer nothing.
   */
  lead?: () => Promise<string | null>
  /**
   * The answer as the client gets it, last of all: with the token's
   * pass-only kept values masked (kept-masks.ts, #158). A failure here
   * answers that PCP went wrong rather than the answer unmasked.
   */
  mask?: (result: CallToolResult) => Promise<CallToolResult>
  /**
   * The app reads structuredContent and not the text (its client profile's
   * structuredAnswers): a JSON answer has it always (withStructuredJson).
   */
  structuredAnswers?: boolean
  /**
   * Runs a registered tool's whole call (`run`, its answer as the client gets
   * it) so that it may answer before it is done (calls/early.ts). `routed` is
   * the tool it became (Dispatch). Not used for a tool that declares an
   * output, which an early answer would not fit.
   */
  release?: (
    call: {
      entry: Tool
      routed: Tool | null
      args: unknown
      signal: AbortSignal
    },
    run: (signal: AbortSignal) => Promise<CallToolResult>,
  ) => Promise<CallToolResult>
}

/**
 * The permission request a result asks the owner about: its link, the last
 * line of its text, on PCP's own address. Null when it asks nothing.
 */
export function permissionLinkIn(
  result: CallToolResult,
  publicUrl: string,
): NeedsOwner | null {
  return ownerLinkIn(result, {
    prefix: `${publicUrl.replace(/\/+$/, "")}/permissions/`,
    label: PERMISSION_LINK_LABEL,
  }) as NeedsOwner | null
}

/**
 * What PCP's server log says of what no client hears; `fault` is what the
 * client was told instead, whose reference finds the line.
 */
function report(event: ServeEvent, fault: InternalFault): void {
  switch (event.kind) {
    case "threw":
      console.error("[gateway] tool failed", {
        tool: event.tool,
        reference: fault.reference,
        reason: fault.reason,
        error: event.error,
      })
      break
    case "output_mismatch":
      console.error("[gateway] answer does not fit the output schema", {
        tool: event.tool,
        reference: fault.reference,
        problems: event.problems,
      })
      break
    case "finished_late":
      console.info(
        `[gateway] ${event.tool} finished after answering that it was still going: ${event.ok ? "done" : `failed (${event.code ?? "error"})`}`,
      )
  }
}

/** The package's options for PCP's hooks, for one call. */
function serveOptions(
  hooks: ServeHooks,
  onRateLimited: (retryAfterMs: number) => void,
): ServeOptions<unknown, LogNote> {
  // The package words a fault itself only for an answer outside its schema.
  const mismatch = internalFault(null, "answer_shape")
  let thrown = mismatch

  return {
    meta: PCP_META,
    expectedError: (error) => {
      const expected = expectedPcpError(error)

      if (error instanceof RateLimitedError) {
        onRateLimited(error.retryAfterMs)
      }

      if (expected) {
        return expected
      }

      thrown = internalFault(error)
      return { message: thrown.message, code: "internal" }
    },
    internalMessage: mismatch.message,
    placeholders: [KEPT_RESULT_PLACEHOLDER],
    ownerLink: (result) => permissionLinkIn(result, hooks.publicUrl),
    log: hooks.log,
    scope: withLogNote,
    report: (event) =>
      report(event, event.kind === "threw" ? thrown : mismatch),
  }
}

/**
 * A text of its own in front of a served result. structuredContent stays
 * as it is, and carries the text in `_meta` as a renamed argument's note
 * does; in front, so an answer that asks the owner still ends with its
 * link.
 */
export function withLeadText(
  result: CallToolResult,
  lead: string,
): CallToolResult {
  const notes = result._meta?.[NOTES_META_KEY]

  return {
    ...result,
    content: [{ type: "text", text: lead }, ...result.content],
    ...(result.structuredContent !== undefined
      ? {
          _meta: {
            ...result._meta,
            [NOTES_META_KEY]: [
              lead,
              ...(Array.isArray(notes) ? (notes as string[]) : []),
            ],
          },
        }
      : {}),
  }
}

/** One call of a tool, start to end. */
export async function serveTool(
  tool: Tool & { dropped?: DroppedArguments },
  sent: unknown,
  request: ServerContext,
  hooks: ServeHooks,
): Promise<CallToolResult> {
  const kept =
    tool.dropped && sent !== null && typeof sent === "object"
      ? withoutDropped(sent as Record<string, unknown>, tool.dropped)
      : { args: sent, notes: [] }
  // The package's outcome of a thrown refusal has its words and code only.
  let retryAfterMs: number | undefined
  const served = await kitServeTool(
    tool,
    kept.args,
    request,
    serveOptions(hooks, (wait) => {
      retryAfterMs = wait
    }),
  )
  const answer =
    retryAfterMs === undefined ? served : withRetryAfter(served, retryAfterMs)
  const result =
    kept.notes.length > 0 ? withLeadText(answer, kept.notes.join("\n")) : answer

  if (!hooks.lead) {
    return result
  }

  const lead = await hooks.lead().catch((error: unknown) => {
    console.error("[gateway] an answer's lead failed", {
      tool: tool.name,
      error,
    })
    return null
  })

  return lead ? withLeadText(result, lead) : result
}

/**
 * What a call of a registered tool may become before it is served: another
 * tool with its own arguments (execute_<tier> naming one of PCP's own tools,
 * gateway.ts), or null to serve the tool itself. A note goes in front of the
 * answer (a client prefix read as the bare name).
 */
export type Dispatch = (sent: unknown) => {
  tool: Tool
  args: unknown
  note?: string | null
  /**
   * The entry it came through declares no output schema: structuredContent
   * that only repeats the text is dropped (withoutRepeatedStructure).
   */
  plain?: boolean
} | null

/**
 * A result without the structuredContent its text already is, for an entry
 * that declares no output schema (execute_<tier> running one of PCP's own
 * tools): a client that shows both would show it twice. A needs_owner
 * answer keeps it: it is how a client knows the owner is asked (its kind,
 * reason, request and link), which is more than words to show.
 */
export function withoutRepeatedStructure(
  result: CallToolResult,
): CallToolResult {
  const structured = result.structuredContent

  if (
    structured === undefined ||
    (structured as { kind?: unknown }).kind === "needs_owner"
  ) {
    return result
  }

  const repeats = result.content.some((part) => {
    if (part.type !== "text") {
      return false
    }

    try {
      return sameJson(JSON.parse(part.text), structured)
    } catch {
      return false
    }
  })

  if (!repeats) {
    return result
  }

  const rest = { ...result }
  delete rest.structuredContent
  return rest
}

/** Where withStructuredJson puts the texts beside an answer's JSON. */
export const STRUCTURED_NOTES_KEY = "pcp_notes"

/**
 * An answer whose text is JSON with that JSON as structuredContent too, for
 * an app that reads it in place of the text. Read from the text as it is
 * sent (shaped, cut, masked), so it never holds more than that says. The
 * texts beside the JSON (a lead, a reminder, a note on a preview) go in
 * under `pcp_notes`, or such an app would lose them; a list then goes under
 * `result`, as an older protocol wraps one. Left as it is: an answer that
 * has structuredContent, an error, one in words, and one with several JSON
 * texts or anything but text, which one value cannot stand for.
 */
export function withStructuredJson(result: CallToolResult): CallToolResult {
  if (result.isError === true || result.structuredContent !== undefined) {
    return result
  }

  const values: object[] = []
  const notes: string[] = []

  for (const part of result.content) {
    if (part.type !== "text") {
      return result
    }

    const value = jsonIn(part.text)

    if (value) {
      values.push(value)
    } else {
      notes.push(part.text)
    }
  }

  const [value] = values

  if (value === undefined || values.length > 1) {
    return result
  }

  const structured =
    notes.length === 0
      ? value
      : {
          ...(Array.isArray(value) ? { result: value } : value),
          [STRUCTURED_NOTES_KEY]: notes,
        }

  return {
    ...result,
    structuredContent: structured as CallToolResult["structuredContent"],
  }
}

/** The object or list a text is the JSON of; null for anything else. */
function jsonIn(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" ? value : null
  } catch {
    return null
  }
}

/**
 * What a tool answers when masking a value kept from the assistant (#158)
 * left its structured answer outside the tool's output schema.
 */
export const MASKED_OUT_OF_SHAPE =
  "This answer held a value kept from you (a result keep made, which PCP never reads out), shown as [kept: <id>], and with it in place the answer no longer has this tool's shape. Ask for that part as a handle with keep instead, and pass the handle on."

/**
 * The answer through `mask`: PCP's own fault when that fails, never the
 * answer unmasked. Masking runs after the answer was checked against the
 * tool's output schema, so a structured answer it changed is checked again
 * (`output`), and one that no longer fits says why rather than failing the
 * client's own check.
 */
export async function masked(
  result: CallToolResult,
  mask: (result: CallToolResult) => Promise<CallToolResult>,
  tool: string,
  output?: () => unknown,
): Promise<CallToolResult> {
  let out: CallToolResult

  try {
    out = await mask(result)
  } catch (error) {
    const { reference, reason, message } = internalFault(error)
    console.error("[gateway] an answer could not be masked", {
      tool,
      reference,
      reason,
      error,
    })
    return toCallToolResult(toolError(message, { code: "internal" }))
  }

  if (
    output &&
    !out.isError &&
    out.structuredContent !== undefined &&
    !sameJson(out.structuredContent, result.structuredContent) &&
    validate(output(), out.structuredContent, { handles: false }).length > 0
  ) {
    return toCallToolResult(
      toolError(MASKED_OUT_OF_SHAPE, { code: "pass_only" }),
    )
  }

  return out
}

/** How a tool is registered beyond the package's own. */
export type RegisterOptions = {
  /**
   * A line in front of every answer, for a name kept only for a while
   * (docs/breaking-changes.md): what to call instead.
   */
  note?: string
  /** What a call may become instead (Dispatch). */
  dispatch?: Dispatch
}

/**
 * Registers a tool on an MCP server, served as above: the package's
 * registerTool, but for its handler, which is PCP's serveTool so the lead
 * goes in front of the answer.
 */
export function registerTool(
  server: McpServer,
  tool: Tool,
  hooks: ServeHooks,
  { note, dispatch }: RegisterOptions = {},
): void {
  const output = tool.output
    ? publishedSchema(() => tool.outputSchema()!)
    : undefined

  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: publishedSchema(() => tool.inputSchema()),
      ...(output ? { outputSchema: output } : {}),
      annotations: tool.annotations,
      ...(tool.meta ? { _meta: tool.meta } : {}),
    },
    async (args, ctx) => {
      const routed = dispatch?.(args) ?? null
      const run = async (signal: AbortSignal) => {
        const request = { ...ctx, mcpReq: { ...ctx.mcpReq, signal } }
        const served = await withWhy(whyOf(args), () =>
          routed
            ? serveTool(routed.tool, routed.args, request, hooks)
            : serveTool(tool, args, request, hooks),
        )
        const result = routed?.plain ? withoutRepeatedStructure(served) : served
        const lead = [note, routed?.note].filter(
          (line): line is string => typeof line === "string" && line !== "",
        )

        const answer =
          lead.length > 0 ? withLeadText(result, lead.join("\n")) : result

        const shown = hooks.mask
          ? await masked(
              answer,
              hooks.mask,
              tool.name,
              tool.output ? () => tool.outputSchema() : undefined,
            )
          : answer

        return hooks.structuredAnswers ? withStructuredJson(shown) : shown
      }
      const { signal } = ctx.mcpReq

      return hooks.release && !tool.output
        ? hooks.release(
            { entry: tool, routed: routed?.tool ?? null, args, signal },
            run,
          )
        : run(signal)
    },
  )
}

/**
 * What tools/list answers: these tools only, as registerTool publishes
 * them. Every other registered tool still answers a call by its name (one
 * kept for a while, or one reached through another), unlisted. Called
 * once the tools are registered, it takes the place of the SDK's listing.
 */
export function listOnly(server: McpServer, tools: Tool[]): void {
  server.server.setRequestHandler("tools/list", () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema() as {
        type: "object"
        [key: string]: unknown
      },
      ...(tool.output
        ? {
            outputSchema: tool.outputSchema() as {
              type: "object"
              [key: string]: unknown
            },
          }
        : {}),
      annotations: tool.annotations,
      ...(tool.meta ? { _meta: tool.meta } : {}),
    })),
  }))
}
