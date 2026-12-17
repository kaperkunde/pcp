import type { VaultContext } from "../context"
import { db } from "../db"
import { OWN_SERVER_ID } from "../program-tools"
import { byServerName, openServer } from "../server-meta"
import { accessKey } from "../tool-access"
import { byToolName, openTools, TOOL_ABOUT_SELECT } from "../tool-rows"
import { loadToolTiers } from "../tool-tiers"
import { readWebSearchConfig } from "../websearch/config"
import { AGENT_SERVER_KINDS } from "./catalogue"
import {
  agentSecretChoices,
  readAgentConfig,
  type AgentToolPick,
  type AiAgentConfig,
} from "./config"
import { oneLine } from "./text"

/**
 * What Settings → AI agent shows (#237): the agent as set, the secrets to
 * pick its key from, and the Read tools it may be given, by server. Never
 * a value: secrets by name, tools by name.
 */

export type AgentToolChoice = {
  serverId: string
  serverName: string
  slug: string
  enabled: boolean
  tools: Array<{
    name: string
    title: string | null
    /** The start of its description, for the search box (#251). */
    description: string
  }>
}

export type AgentOverview = {
  config: AiAgentConfig | null
  secrets: Array<{ id: string; name: string }>
  /** The servers whose Read tools the agent may be given, each with them. */
  servers: AgentToolChoice[]
  /** Whether web search is set up, for PCP's web_search. */
  webSearch: boolean
  /** Picks the owner made that are no longer a Read tool of the vault. */
  gone: number
}

export async function agentOverview(ctx: VaultContext): Promise<AgentOverview> {
  const [config, secrets, rows, webSearch] = await Promise.all([
    readAgentConfig(ctx),
    agentSecretChoices(ctx),
    db().mcpServer.findMany({
      where: { vaultId: ctx.vaultId, kind: { in: [...AGENT_SERVER_KINDS] } },
      include: { tools: { select: TOOL_ABOUT_SELECT } },
    }),
    readWebSearchConfig(ctx),
  ])
  const opened = rows
    .map((row) => ({
      ...openServer(ctx, row),
      tools: openTools(ctx, row.tools).sort(byToolName),
    }))
    .sort(byServerName)
  const tiers = await loadToolTiers(ctx, opened)
  const servers = opened
    .map((server) => ({
      serverId: server.id,
      serverName: server.name,
      slug: server.slug,
      enabled: server.enabled,
      tools: server.tools
        .filter(
          (tool) => tiers.get(accessKey(server.id, tool.name))?.tier === "read",
        )
        .map((tool) => ({
          name: tool.name,
          title: tool.title ?? null,
          description: oneLine(tool.description ?? "").slice(0, 300),
        })),
    }))
    .filter((server) => server.tools.length > 0)
  const readable = new Set(
    servers.flatMap((server) =>
      server.tools.map((tool) => `${server.serverId}/${tool.name}`),
    ),
  )
  const isLive = (pick: AgentToolPick) =>
    pick.serverId === OWN_SERVER_ID ||
    readable.has(`${pick.serverId}/${pick.tool}`)

  return {
    config,
    secrets,
    servers,
    webSearch: webSearch !== null,
    gone: (config?.features.reviewRequests.tools ?? []).filter(
      (pick) => !isLive(pick),
    ).length,
  }
}
