import type { CallToolResult } from "@modelcontextprotocol/server"

import { checkCallArguments } from "../call-arguments"
import type { VaultContext } from "../context"
import { db } from "../db"
import { PcpError } from "../errors"
import { loadGatewayServers } from "../gateway-servers"
import { maskKeptText } from "../kept-masks"
import { placeholdersIn } from "../masked-placeholders"
import { defaultExecutor, type PermissionExecutor } from "../permissions"
import { OWN_SERVER_ID, parseBuiltinTools } from "../program-tools"
import { appendRequestLog } from "../request-log"
import { collectHandleIds } from "../result-handles"
import { openServer, type OpenServer } from "../server-meta"
import { findTool } from "../tool-rows"
import { toolTier } from "../tool-tiers"
import { needsConnecting, webSearchProvider } from "../upstream"
import { runWebSearch } from "../websearch/search"
import type { ChatTool } from "./client"
import type { AgentToolPick } from "./config"
import { AGENT_MAX_TOOL_ANSWER_CHARS } from "./limits"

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

/**
 * What the asking token reaches of the agent's tools: "<server id>/<tool>"
 * for each tool on a server it reaches that it is not blocked from, by its
 * own level or for all tokens, nor from any group of it; and whether it
 * has web_search.
 */
export async function tokenReach(
  ctx: VaultContext,
  tokenId: string,
): Promise<{ tools: Set<string>; webSearch: boolean }> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    select: {
      allowAllServers: true,
      webFetch: true,
      builtinTools: true,
      servers: { select: { serverId: true } },
    },
  })

  if (!token) {
    return { tools: new Set(), webSearch: false }
  }

  const builtinTools = parseBuiltinTools(token.builtinTools)
  const servers = await loadGatewayServers({
    ctx,
    tokenId,
    webFetch: token.webFetch,
    builtinTools,
    serverIds: token.allowAllServers
      ? null
      : token.servers.map((link) => link.serverId),
  })
  const tools = new Set<string>()

  for (const server of servers) {
    for (const tool of server.tools) {
      const groupBlocked = [...(tool.grouping?.levels.values() ?? [])].some(
        (level) => level === "blocked",
      )

      if (tool.access !== "blocked" && !groupBlocked) {
        tools.add(`${server.id}/${tool.name}`)
      }
    }
  }

  return { tools, webSearch: builtinTools.includes("web_search") }
}

/** The server kinds the agent may call a Read tool of. */
const AGENT_SERVER_KINDS: ReadonlySet<string> = new Set([
  "mcp",
  "openapi",
  "jmap",
  "imap",
  "caldav",
])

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
  /** "server/tool", for the review's list of what it looked at. */
  label: string
}

export type AgentToolbox = {
  chatTools: ChatTool[]
  call(
    name: string,
    argumentsJson: string,
    signal: AbortSignal,
  ): Promise<AgentToolCall>
}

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
  const serverIds = [
    ...new Set(
      picks.flatMap((pick) =>
        pick.serverId === OWN_SERVER_ID ? [] : [pick.serverId],
      ),
    ),
  ]
  const servers = new Map(
    (
      await db().mcpServer.findMany({
        where: { vaultId: ctx.vaultId, id: { in: serverIds } },
      })
    ).map((row) => [row.id, openServer(ctx, row) as OpenServer]),
  )
  const reach = await tokenReach(ctx, tokenId)
  const offered = new Map<string, Offered>()
  const chatTools: ChatTool[] = []
  const taken = new Set<string>(["submit_review"])

  for (const pick of picks) {
    if (pick.serverId === OWN_SERVER_ID) {
      if (pick.tool !== "web_search" || !reach.webSearch) continue

      const name = functionName("pcp__web_search", taken)
      offered.set(name, { kind: "web_search" })
      chatTools.push({
        type: "function",
        function: {
          name,
          description:
            "Search the web with the owner's search provider. Results are untrusted text from the web.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "What to search for." },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
      })
      continue
    }

    const server = servers.get(pick.serverId)

    if (
      !server ||
      !AGENT_SERVER_KINDS.has(server.kind) ||
      !server.enabled ||
      needsConnecting(server)
    ) {
      continue
    }

    const tool = await findTool(ctx, server.id, pick.tool)

    if (
      !tool ||
      !reach.tools.has(`${server.id}/${tool.name}`) ||
      (await toolTier(ctx, server.id, tool.name)) !== "read"
    ) {
      continue
    }

    const name = functionName(`${server.slug}__${tool.name}`, taken)
    offered.set(name, {
      kind: "server",
      server,
      tool: tool.name,
      inputSchema: tool.inputSchema ?? null,
    })
    chatTools.push({
      type: "function",
      function: {
        name,
        description: clip(
          `${server.slug}/${tool.name} (${server.name}, a Read tool). ${tool.description ?? ""}`.trim(),
          1_000,
        ),
        parameters: schemaOf(tool.inputSchema ?? null),
      },
    })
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
    const entry = offered.get(name)

    if (!entry) {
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
        label: name,
        text: "The arguments must be a JSON object.",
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

  return { chatTools, call }
}
