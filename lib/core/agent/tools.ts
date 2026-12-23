import type { CallToolResult } from "@modelcontextprotocol/server"

import { checkCallArguments } from "../call-arguments"
import type { VaultContext } from "../context"
import { PcpError } from "../errors"
import { maskKeptText } from "../kept-masks"
import { placeholdersIn } from "../masked-placeholders"
import { defaultExecutor, type PermissionExecutor } from "../permissions"
import { OWN_SERVER_ID } from "../program-tools"
import { appendRequestLog } from "../request-log"
import { collectHandleIds } from "../result-handles"
import type { OpenServer } from "../server-meta"
import { toolTier } from "../tool-tiers"
import { webSearchProvider } from "../upstream"
import { readWebSearchConfig } from "../websearch/config"
import { runWebSearch } from "../websearch/search"
import {
  agentCatalogue,
  tokenReach,
  WEB_SEARCH_KEY,
  webSearchEntry,
  type CatalogueEntry,
} from "./catalogue"
import type { ChatTool } from "./client"
import type { AgentToolPick } from "./config"
import {
  AGENT_MAX_ASK_REASON_CHARS,
  AGENT_MAX_CATALOGUE_LINES,
  AGENT_MAX_DESCRIPTION_CHARS,
  AGENT_MAX_TOOL_ANSWER_CHARS,
  AGENT_MAX_TOOL_ASKS,
} from "./limits"
import { cleanText, oneLine } from "./text"

export { tokenReach }

/**
 * The tools the owner's AI agent may call while it reviews a request
 * (#237): the owner's pick is the grant, and nothing else is offered or
 * run. Each is one of the vault's MCP servers, API endpoints, mail or
 * calendar accounts (not the browser, a wrapper, an SSH server, a store or
 * a service: what they do reaches further than a read), switched on and
 * connected, and Read when it is called (tool-tiers.ts, the one truth: a
 * tool the owner moved up since it was picked is refused); or PCP's own
 * web_search, whose queries go to the owner's search provider.
 *
 * A call's arguments are checked by the one validator before anything
 * runs, with no secret, handle or placeholder in them; it goes through
 * upstream.ts callServerTool (pacing and the gate) as a call of no token,
 * and its answer is text only, cut short, never kept, and masked for the
 * asking token's pass-only values before the model reads it. Every call
 * is a line in the request log (tool "ai_agent"), never its arguments. A
 * call never asks the owner: a refusal is an answer the model reads.
 *
 * The agent works for the owner on one token's request, so it reaches no
 * further than that token: of the owner's picks, only the tools the asking
 * token reaches and is not blocked from (nor from any group of them), and
 * web_search only for a token that has it, checked when the tools are
 * offered and again at each call (`tokenReach`). The asking assistant's
 * text could steer the agent's arguments; it never steers it to a tool the
 * token itself could not use.
 */

/** The largest input schema handed to the model as it is. */
const MAX_SCHEMA_CHARS = 8_000

type Offered =
  | {
      kind: "server"
      server: OpenServer
      tool: string
      inputSchema: string | null
    }
  | { kind: "web_search" }

export type AgentToolCall = {
  /** What the model reads: the answer's text, or why it was refused. */
  text: string
  ok: boolean
  /**
   * "server/tool", for the review's list of what it looked at; empty for
   * PCP's own list of tools (#251), which looks nothing up.
   */
  label: string
}

/** A tool the agent asked the owner for while it reviewed (#251). */
export type ToolAsk = {
  /** "<server id>/<tool>", as the owner's picks key it. */
  key: string
  /** "<short name>/<tool>". */
  label: string
  /** Why, in the model's words: shown to the owner as plain text. */
  reason: string
}

export type AgentToolbox = {
  chatTools: ChatTool[]
  call(
    name: string,
    argumentsJson: string,
    signal: AbortSignal,
  ): Promise<AgentToolCall>
  /** The tools it asked the owner for, in order (#251). */
  asks?(): ToolAsk[]
}

/**
 * PCP's own functions the agent always has (#251): the list of every tool
 * it could be given for this request, one tool described whole, and the
 * one way to ask the owner for more. None of them calls anything.
 */
export const FIND_TOOLS = "pcp_find_tools"
export const DESCRIBE_TOOL = "pcp_describe_tool"
export const REQUEST_TOOLS = "pcp_request_tools"

const CATALOGUE_TOOLS: ChatTool[] = [
  {
    type: "function",
    function: {
      name: FIND_TOOLS,
      description:
        "List the tools you could be given for this request (the owner's Read tools that the asking token may use), with whether you have each. You can call only the ones you have; ask the owner for another with pcp_request_tools.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Words to look for in a tool's name, server or description. Leave it out to list them all.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: DESCRIBE_TOOL,
      description:
        "Read one tool from pcp_find_tools in full: its description and its input schema.",
      parameters: {
        type: "object",
        properties: {
          tool: {
            type: "string",
            description: "The tool as pcp_find_tools names it: server/tool.",
          },
        },
        required: ["tool"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: REQUEST_TOOLS,
      description:
        "Ask the owner to let you use tools you do not have, when one would settle a question about this request. It grants nothing now: the owner sees your ask beside your review and decides; if they allow a tool, you review the request again with it. Then finish your review with what you have.",
      parameters: {
        type: "object",
        properties: {
          tools: {
            type: "array",
            maxItems: AGENT_MAX_TOOL_ASKS,
            items: {
              type: "object",
              properties: {
                tool: {
                  type: "string",
                  description:
                    "The tool as pcp_find_tools names it: server/tool.",
                },
                reason: {
                  type: "string",
                  description:
                    "What you would check with it, in one sentence for the owner.",
                },
              },
              required: ["tool", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["tools"],
        additionalProperties: false,
      },
    },
  },
]

/** A function name a chat API takes: [a-zA-Z0-9_-], at most 64. */
function functionName(raw: string, taken: Set<string>): string {
  const base = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 56) || "tool"
  let name = base
  let n = 2

  while (taken.has(name)) {
    name = `${base}_${n++}`
  }

  taken.add(name)
  return name
}

function schemaOf(text: string | null): Record<string, unknown> {
  if (text && text.length <= MAX_SCHEMA_CHARS) {
    try {
      const parsed = JSON.parse(text) as unknown

      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as { type?: unknown }).type === "object"
      ) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Not JSON: an open object below.
    }
  }

  return { type: "object" }
}

/** The text of an answer the model reads: text parts, else its structured content. */
export function answerText(result: CallToolResult): string {
  const parts = (result.content ?? []).map((part) =>
    part.type === "text" ? part.text : `[${part.type}: not shown]`,
  )
  const joined =
    parts.join("\n").trim() ||
    (result.structuredContent !== undefined
      ? JSON.stringify(result.structuredContent)
      : "")

  return clip(joined || "(an empty answer)", AGENT_MAX_TOOL_ANSWER_CHARS)
}

function clip(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`
    : text
}

/**
 * The tools a review offers: the owner's picks that are there and usable
 * now, each as a function, and the one way to call them.
 */
export async function agentToolbox(
  ctx: VaultContext,
  picks: AgentToolPick[],
  {
    tokenId,
    requestId,
    publicUrl,
    executor = defaultExecutor,
    searchProvider = webSearchProvider,
  }: {
    /** The token whose request is reviewed: its pass-only values are masked. */
    tokenId: string
    requestId: string
    publicUrl: string
    executor?: PermissionExecutor
    /** web_search's provider; replaced in tests. */
    searchProvider?: typeof webSearchProvider
  },
): Promise<AgentToolbox> {
  const reach = await tokenReach(ctx, tokenId)
  const catalogue = await agentCatalogue(ctx, tokenId, {
    webSearch: (await readWebSearchConfig(ctx)) !== null,
  })
  const listed = new Map(catalogue.map((entry) => [entry.key, entry]))
  const offered = new Map<string, Offered>()
  /** The keys of the tools it has, for the list. */
  const given = new Set<string>()
  const chatTools: ChatTool[] = []
  const taken = new Set<string>([
    "submit_review",
    // agent/trouble.ts, which adds it (its import would be a circle).
    "pcp_report_trouble",
    ...CATALOGUE_TOOLS.map((tool) => tool.function.name),
  ])

  for (const pick of picks) {
    if (pick.serverId === OWN_SERVER_ID) {
      if (pick.tool !== "web_search" || !reach.webSearch) continue

      const name = functionName("pcp__web_search", taken)
      offered.set(name, { kind: "web_search" })
      given.add(WEB_SEARCH_KEY)
      chatTools.push({
        type: "function",
        function: {
          name,
          description: webSearchEntry().description,
          parameters: schemaOf(webSearchEntry().inputSchema),
        },
      })
      continue
    }

    // Of its kinds, switched on, connected, Read now and in the token's
    // reach: the catalogue holds no other.
    const entry = listed.get(`${pick.serverId}/${pick.tool}`)

    if (!entry?.server) {
      continue
    }

    const name = functionName(`${entry.slug}__${entry.tool}`, taken)
    offered.set(name, {
      kind: "server",
      server: entry.server,
      tool: entry.tool,
      inputSchema: entry.inputSchema,
    })
    given.add(entry.key)
    chatTools.push({
      type: "function",
      function: {
        name,
        description: clip(
          `${entry.label} (${entry.serverName}, a Read tool). ${entry.description}`.trim(),
          1_000,
        ),
        parameters: schemaOf(entry.inputSchema),
      },
    })
  }

  chatTools.push(...CATALOGUE_TOOLS)
  const asked: ToolAsk[] = []
  const byLabel = (raw: unknown) => {
    if (typeof raw !== "string") return null
    const wanted = raw.trim().toLowerCase()
    return (
      catalogue.find(
        (entry) =>
          entry.label.toLowerCase() === wanted ||
          entry.key.toLowerCase() === wanted,
      ) ?? null
    )
  }
  const status = (entry: CatalogueEntry) =>
    given.has(entry.key)
      ? "you have it"
      : asked.some((ask) => ask.key === entry.key)
        ? "asked the owner for it"
        : "ask the owner for it with pcp_request_tools"

  /** PCP's own list, one tool, and asks (#251): nothing is called. */
  function catalogueCall(name: string, args: Record<string, unknown>) {
    if (name === FIND_TOOLS) {
      const words =
        typeof args.query === "string"
          ? args.query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)
          : []
      const found = catalogue.filter((entry) => {
        const text =
          `${entry.label} ${entry.serverName} ${entry.title ?? ""} ${entry.description}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })

      if (found.length === 0) {
        return words.length > 0
          ? "No tool matches those words. Try fewer, or leave the query out."
          : "There is no tool you could be given for this request."
      }

      const shown = found.slice(0, AGENT_MAX_CATALOGUE_LINES)
      return [
        `${found.length} tool${found.length === 1 ? "" : "s"} you could be given for this request${found.length > shown.length ? ` (the first ${shown.length}: narrow it with a query)` : ""}:`,
        ...shown.map(
          (entry) =>
            `- ${entry.label} [${status(entry)}]: ${clip(oneLine(entry.title ? `${entry.title}. ${entry.description}` : entry.description), 200)}`,
        ),
      ].join("\n")
    }

    if (name === DESCRIBE_TOOL) {
      const entry = byLabel(args.tool)

      if (!entry) {
        return "There is no such tool among the ones you could be given. Use a name from pcp_find_tools."
      }

      return [
        `${entry.label} (${entry.serverName}, a Read tool) [${status(entry)}]`,
        entry.title ? `Title: ${entry.title}` : null,
        `Description:\n${clip(entry.description || "(none)", AGENT_MAX_DESCRIPTION_CHARS)}`,
        `Input schema:\n${clip(entry.inputSchema ?? '{"type":"object"}', MAX_SCHEMA_CHARS)}`,
      ]
        .filter(Boolean)
        .join("\n\n")
    }

    const items = Array.isArray(args.tools) ? args.tools : []
    const lines: string[] = []

    for (const item of items.slice(0, AGENT_MAX_TOOL_ASKS)) {
      const fields =
        item && typeof item === "object"
          ? (item as { tool?: unknown; reason?: unknown })
          : {}
      const entry = byLabel(fields.tool)
      const named = typeof fields.tool === "string" ? fields.tool : "?"

      if (!entry) {
        lines.push(`${clip(named, 80)}: no such tool you could be given.`)
      } else if (given.has(entry.key)) {
        lines.push(`${entry.label}: you have it already; call it.`)
      } else if (asked.some((ask) => ask.key === entry.key)) {
        lines.push(`${entry.label}: asked already.`)
      } else if (asked.length >= AGENT_MAX_TOOL_ASKS) {
        lines.push(
          `${entry.label}: not asked, at most ${AGENT_MAX_TOOL_ASKS} a review.`,
        )
      } else {
        asked.push({
          key: entry.key,
          label: entry.label,
          reason: cleanText(
            typeof fields.reason === "string" ? fields.reason : "",
            AGENT_MAX_ASK_REASON_CHARS,
          ),
        })
        lines.push(`${entry.label}: asked.`)
      }
    }

    if (lines.length === 0) {
      return "Name at least one tool from pcp_find_tools, with a reason."
    }

    return `${lines.join("\n")}\n\nNothing is granted now: the owner sees what you asked for beside your review. If they allow it, you review this request again with it. Finish your review now with what you have, and say what you could not check.`
  }

  const log = (
    label: { server?: string; upstreamTool?: string },
    ok: boolean,
    started: number,
    error?: string,
  ) =>
    appendRequestLog({
      vaultId: ctx.vaultId,
      dek: ctx.dek,
      tokenId,
      tool: "ai_agent",
      ...label,
      request: requestId,
      ok,
      ms: Date.now() - started,
      ...(error ? { error } : {}),
    })

  async function call(
    name: string,
    argumentsJson: string,
    signal: AbortSignal,
  ): Promise<AgentToolCall> {
    const builtin = CATALOGUE_TOOLS.some((tool) => tool.function.name === name)
    const entry = offered.get(name)

    if (!entry && !builtin) {
      return {
        ok: false,
        label: name.slice(0, 80),
        text: "There is no such tool. Use only the tools you were given.",
      }
    }

    let args: unknown

    try {
      args = argumentsJson.trim() ? JSON.parse(argumentsJson) : {}
    } catch {
      args = null
    }

    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return {
        ok: false,
        label: builtin ? "" : name,
        text: "The arguments must be a JSON object.",
      }
    }

    if (!entry) {
      return {
        ok: true,
        label: "",
        text: catalogueCall(name, args as Record<string, unknown>),
      }
    }

    const started = Date.now()

    if (entry.kind === "web_search") {
      if (!(await tokenReach(ctx, tokenId)).webSearch) {
        void log(
          { server: "pcp", upstreamTool: "web_search" },
          false,
          started,
          "refused",
        )
        return {
          ok: false,
          label: "pcp/web_search",
          text: "The token whose request this is cannot search the web, so the search is not run.",
        }
      }

      const query = (args as { query?: unknown }).query

      if (typeof query !== "string" || !query.trim()) {
        return { ok: false, label: "pcp/web_search", text: "Give a query." }
      }

      try {
        const outcome = await runWebSearch(
          ctx,
          { query: query.slice(0, 400), limit: 8 },
          { prepare: searchProvider, signal, publicUrl },
        )
        void log(
          { server: "pcp", upstreamTool: "web_search" },
          outcome.type === "results",
          started,
        )

        if (outcome.type !== "results") {
          return {
            ok: false,
            label: "pcp/web_search",
            text:
              outcome.type === "setup"
                ? "The owner has not set up web search."
                : "The search did not give results.",
          }
        }

        return {
          ok: true,
          label: "pcp/web_search",
          text: await maskKeptText(
            ctx,
            tokenId,
            clip(JSON.stringify(outcome.results), AGENT_MAX_TOOL_ANSWER_CHARS),
          ),
        }
      } catch {
        void log(
          { server: "pcp", upstreamTool: "web_search" },
          false,
          started,
          "failed",
        )
        return {
          ok: false,
          label: "pcp/web_search",
          text: "The search failed.",
        }
      }
    }

    const { server, tool } = entry
    const label = `${server.slug}/${tool}`
    const refuse = (text: string) => {
      void log(
        { server: server.slug, upstreamTool: tool },
        false,
        started,
        "refused",
      )
      return { ok: false, label, text }
    }

    // Read when it is called, never a tool the owner has moved up since.
    if ((await toolTier(ctx, server.id, tool)) !== "read") {
      return refuse(`${label} is not a Read tool now, so it is not run.`)
    }

    // Nor one the asking token is blocked from now, or cannot reach.
    if (!(await tokenReach(ctx, tokenId)).tools.has(`${server.id}/${tool}`)) {
      return refuse(
        `The token whose request this is cannot use ${label}, so it is not run.`,
      )
    }

    if (
      collectHandleIds(args, { loose: true }).length > 0 ||
      placeholdersIn(args).kept.length > 0 ||
      placeholdersIn(args).other !== null
    ) {
      return refuse(
        "Arguments may not hold a kept result's handle or a placeholder.",
      )
    }

    const checked = await checkCallArguments(
      server,
      tool,
      entry.inputSchema,
      args as Record<string, unknown>,
      { secretAt: () => false, target: label },
    )

    if (!checked.fits) {
      return refuse(
        `${label} does not take those arguments: ${checked.problems.join("; ").slice(0, 400)}`,
      )
    }

    try {
      const answer = await executor.callTool(ctx, server, tool, checked.args, {
        publicUrl,
        signal,
      })
      void log(
        { server: server.slug, upstreamTool: tool },
        answer.isError !== true,
        started,
      )

      return {
        ok: answer.isError !== true,
        label,
        text: await maskKeptText(ctx, tokenId, answerText(answer)),
      }
    } catch (error) {
      void log(
        { server: server.slug, upstreamTool: tool },
        false,
        started,
        "failed",
      )
      return {
        ok: false,
        label,
        text: await maskKeptText(
          ctx,
          tokenId,
          error instanceof PcpError
            ? clip(error.message, 400)
            : "The call failed.",
        ),
      }
    }
  }

  return { chatTools, call, asks: () => [...asked] }
}
