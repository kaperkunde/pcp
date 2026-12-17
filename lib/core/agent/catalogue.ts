import type { VaultContext } from "../context"
import { db } from "../db"
import { loadGatewayServers } from "../gateway-servers"
import { OWN_SERVER_ID, parseBuiltinTools } from "../program-tools"
import { byServerName, openServer, type OpenServer } from "../server-meta"
import { accessKey } from "../tool-access"
import { byToolName, openTools } from "../tool-rows"
import { loadToolTiers } from "../tool-tiers"
import { needsConnecting } from "../upstream"
import type { AgentToolPick } from "./config"

/**
 * What the owner's AI agent could be given while it reviews one token's
 * request (#251): every Read tool the asking token reaches of the kinds
 * the agent may call (an MCP server, an API endpoint, a mail or calendar
 * account, switched on and connected), and PCP's web_search for a token
 * that has it. The agent reads this list (names, descriptions, schemas)
 * to see what it could ask the owner for; it calls only the ones the
 * owner gave it (tools.ts), and asking grants nothing: only the owner's
 * save adds a tool to its picks (`grantReviewTools`).
 *
 * The list stops at the token's reach on purpose: a tool the token itself
 * could not use, or one that writes, is one the agent could never be given
 * for this request, so it is not shown to the agent's provider either.
 */

/** The server kinds the agent may call a Read tool of. */
export const AGENT_SERVER_KINDS: ReadonlySet<string> = new Set([
  "mcp",
  "openapi",
  "jmap",
  "imap",
  "caldav",
])

export type CatalogueEntry = {
  /** "<server id>/<tool>", as the owner's picks key it. */
  key: string
  serverId: string
  /** "<short name>/<tool>": how the agent and the owner name it. */
  label: string
  serverName: string
  slug: string
  tool: string
  title: string | null
  /** The owner's wording when they gave one, else the server's. */
  description: string
  inputSchema: string | null
  /** Open only inside the toolbox: the server to call it on. */
  server: OpenServer | null
}

export const WEB_SEARCH_KEY = `${OWN_SERVER_ID}/web_search`

/** PCP's own web_search, as the list names it. */
export function webSearchEntry(): CatalogueEntry {
  return {
    key: WEB_SEARCH_KEY,
    serverId: OWN_SERVER_ID,
    label: "pcp/web_search",
    serverName: "PCP",
    slug: "pcp",
    tool: "web_search",
    title: "Search the web",
    description:
      "Search the web with the owner's search provider. Results are untrusted text from the web.",
    inputSchema: JSON.stringify({
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
      },
      required: ["query"],
      additionalProperties: false,
    }),
    server: null,
  }
}

/**
 * The tools the agent could be given for a request of this token, by
 * server name and tool name; web_search first when the token has it and
 * the owner set web search up (`webSearch`).
 */
export async function agentCatalogue(
  ctx: VaultContext,
  tokenId: string,
  { webSearch }: { webSearch: boolean },
): Promise<CatalogueEntry[]> {
  const reach = await tokenReach(ctx, tokenId)
  const rows = await db().mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      kind: { in: [...AGENT_SERVER_KINDS] },
      enabled: true,
    },
    include: { tools: true },
  })
  const servers = rows
    .map((row) => ({
      server: openServer(ctx, row) as OpenServer,
      tools: openTools(ctx, row.tools).sort(byToolName),
    }))
    .filter(({ server }) => !needsConnecting(server))
    .sort((a, b) => byServerName(a.server, b.server))
  const tiers = await loadToolTiers(
    ctx,
    servers.map(({ server, tools }) => ({ id: server.id, tools })),
  )
  const entries: CatalogueEntry[] =
    webSearch && reach.webSearch ? [webSearchEntry()] : []

  for (const { server, tools } of servers) {
    for (const tool of tools) {
      const key = accessKey(server.id, tool.name)

      if (!reach.tools.has(key) || tiers.get(key)?.tier !== "read") {
        continue
      }

      entries.push({
        key,
        serverId: server.id,
        label: `${server.slug}/${tool.name}`,
        serverName: server.name,
        slug: server.slug,
        tool: tool.name,
        title: tool.title ?? null,
        description: tool.descriptionOverride ?? tool.description ?? "",
        inputSchema: tool.inputSchema || null,
        server,
      })
    }
  }

  return entries
}

/** Whether a pick is one of the entries. */
export function inCatalogue(
  entries: CatalogueEntry[],
  pick: AgentToolPick,
): boolean {
  const key = accessKey(pick.serverId, pick.tool)
  return entries.some((entry) => entry.key === key)
}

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
