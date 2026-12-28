export type McpResponse = {
  status: number
  wwwAuthenticate: string | null
  body: {
    result?: {
      content?: Array<{ type: string; text?: string; uri?: string }>
      isError?: boolean
      tools?: Array<{
        name: string
        title?: string
        description?: string
        annotations?: { readOnlyHint?: boolean }
        _meta?: { ui?: { resourceUri?: string; visibility?: string[] } }
      }>
      contents?: Array<{
        uri: string
        mimeType?: string
        text?: string
        blob?: string
      }>
      serverInfo?: {
        name: string
        icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>
      }
      // What PCP says in fields as well as text (lib/core/connect.ts).
      structuredContent?: {
        kind?: string
        reason?: string
        request?: string
        permission?: {
          id: string
          status: string
          url: string
          decisions: Array<{ value: string; label: string }>
        }
        connect?: {
          serverId: string
          slug: string
          startUrl: string
        }
        server?: { connected: boolean; toolCount: number }
      }
      // A prompt for the owner (2026-07-28 multi-round-trip results), which
      // PCP never sends.
      resultType?: string
      requestState?: string
      inputRequests?: Record<string, { method: string; params: unknown }>
    } & Record<string, unknown>
    error?: { message: string }
  }
}

/** One JSON-RPC request to /mcp (Streamable HTTP, stateless). */
export async function mcpRequest(
  baseURL: string,
  token: string | null,
  method: string,
  params: unknown = {},
): Promise<McpResponse> {
  const response = await fetch(`${baseURL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })

  return parseResponse(response)
}

async function parseResponse(response: Response): Promise<McpResponse> {
  const text = await response.text()
  const json = text.trimStart().startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "{}")

  return {
    status: response.status,
    wwwAuthenticate: response.headers.get("www-authenticate"),
    body: JSON.parse(json),
  }
}

/**
 * How the note of the owner's answers a session has not heard of starts
 * (permissions.ts answeredNote): put in front of any answer of PCP's own
 * tools, so the helpers below read past it.
 */
const ANSWERED_NOTE = "Answered by the owner since PCP last told you"

/** A result's blocks without that note. */
function answerBlocks(
  response: McpResponse,
): Array<{ type: string; text?: string; uri?: string }> {
  return (response.body.result?.content ?? []).filter(
    (block) => !(block.text ?? "").startsWith(ANSWERED_NOTE),
  )
}

export function toolText(response: McpResponse): string {
  return answerBlocks(response)[0]?.text ?? ""
}

/** Every text block of a result: a notice (a kept answer's) is a block of its own. */
export function allToolText(response: McpResponse): string {
  return (response.body.result?.content ?? [])
    .map((block) => block.text ?? "")
    .join("\n")
}

/** The last text block of a tool's answer: its JSON, after any notes. */
export function lastToolText(response: McpResponse): string {
  return (
    answerBlocks(response)
      .filter((block) => block.type === "text")
      .at(-1)?.text ?? ""
  )
}

/** The gateway's tools that take a call_handle rather than a name. */
const HANDLED = new Set([
  "execute_read",
  "execute_write",
  "execute_destructive",
])

/** The tools a client lists (#113); everything else of PCP's is behind them. */
const ENTRIES = new Set([
  "search",
  "import_file",
  ...["read", "write", "destructive"].flatMap((tier) => [
    `execute_${tier}`,
    `run_${tier}`,
  ]),
])

/**
 * A call of one of PCP's tools by the name it had before #113, as an
 * assistant makes it now: one of PCP's own tools through
 * execute_destructive by name (which runs every tier), describe as search's
 * ref, an entry as it is.
 */
export function entryCall(
  name: string,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  if (ENTRIES.has(name)) {
    return { name, arguments: args }
  }

  if (name === "describe") {
    const { server, tool, ref } = args

    return {
      name: "search",
      arguments: {
        ref:
          typeof server === "string" && typeof tool === "string"
            ? `${server}/${tool}`
            : ref,
      },
    }
  }

  return {
    name: "execute_destructive",
    arguments: { tool: name, arguments: args },
  }
}

/**
 * The call_handle search gives for server/tool's ref, or search's answer
 * when it gives none (no such tool, or one the token cannot see).
 */
export async function describeForCall(
  baseURL: string,
  token: string,
  server: string,
  tool: string,
): Promise<{ handle: string } | { refused: McpResponse }> {
  const described = await mcpRequest(baseURL, token, "tools/call", {
    name: "search",
    arguments: { ref: `${server}/${tool}` },
  })

  if (described.body.result?.isError || !described.body.result) {
    return { refused: described }
  }

  return {
    handle: (JSON.parse(toolText(described)) as { call_handle: string })
      .call_handle,
  }
}

/**
 * A tool's arguments as an assistant sends them: an execute_<tier>
 * written with a server and a tool name looks the tool up with search's
 * ref first and passes its call_handle in their place, as the gateway's
 * instructions say. When search refuses, its answer is the result.
 */
async function withHandle(
  baseURL: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | McpResponse> {
  const { server, tool, ...rest } = args

  if (
    !HANDLED.has(name) ||
    typeof server !== "string" ||
    typeof tool !== "string"
  ) {
    return args
  }

  const described = await describeForCall(baseURL, token, server, tool)

  return "refused" in described
    ? described.refused
    : { call_handle: described.handle, ...rest }
}

function isResponse(
  value: Record<string, unknown> | McpResponse,
): value is McpResponse {
  return "status" in value && "body" in value
}

export async function callTool(
  baseURL: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<McpResponse> {
  const sent = await withHandle(baseURL, token, name, args)

  return isResponse(sent)
    ? sent
    : mcpRequest(baseURL, token, "tools/call", entryCall(name, sent))
}

/** Reads the server's `instructions` through the initialize handshake. */
export async function initialize(
  baseURL: string,
  token: string,
): Promise<{
  instructions: string
  /** What a client lists: search, execute_<tier> and run_<tier> (#113). */
  listed: string[]
  /** Those, and PCP's own tools the token has behind them (search kind pcp). */
  tools: string[]
  serverInfo: NonNullable<McpResponse["body"]["result"]>["serverInfo"]
}> {
  const init = await mcpRequest(baseURL, token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "0" },
  })
  const list = await mcpRequest(baseURL, token, "tools/list")
  const listed = (list.body.result?.tools ?? []).map((tool) => tool.name)
  const own = await mcpRequest(baseURL, token, "tools/call", {
    name: "search",
    arguments: { query: "", kind: "pcp", limit: 50 },
  })

  return {
    instructions: String(init.body.result?.instructions ?? ""),
    listed,
    tools: [
      ...listed,
      ...allToolText(own)
        .split("\n")
        .filter((line) => line.startsWith("pcp "))
        .map((line) => line.split(" ")[1]!),
    ],
    serverInfo: init.body.result?.serverInfo,
  }
}

/**
 * One tools/call on the stateless 2026-07-28 revision: the client's
 * capabilities travel with the request. PCP reads none of them to decide how
 * to ask the owner (always a link, lib/core/permissions.ts); the spec sends
 * them to show that.
 */
export async function mcpToolCall2026(
  baseURL: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  {
    capabilities = {},
    inputResponses,
    requestState,
  }: {
    capabilities?: Record<string, unknown>
    inputResponses?: Record<string, unknown>
    requestState?: string
  } = {},
): Promise<McpResponse> {
  const sent = await withHandle(baseURL, token, name, args)

  if (isResponse(sent)) {
    return sent
  }

  const call = entryCall(name, sent)
  const response = await fetch(`${baseURL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": call.name,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: call.name,
        arguments: call.arguments,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": capabilities,
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "0" },
        },
        ...(inputResponses ? { inputResponses } : {}),
        ...(requestState ? { requestState } : {}),
      },
    }),
  })

  return parseResponse(response)
}
