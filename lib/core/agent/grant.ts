import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, notFound } from "../errors"
import { isOpen } from "../permission-rules"
import { readWebSearchConfig } from "../websearch/config"
import { agentCatalogue } from "./catalogue"
import {
  checkAgentTools,
  readAgentConfig,
  reviewsOn,
  writeAgentConfig,
  type AgentToolPick,
} from "./config"
import { AGENT_MAX_TOOLS } from "./limits"
import { oneLine } from "./text"

/**
 * The tools of the owner's AI agent on a request's page (#251): what it
 * could be given for this request, which it has, and the owner's save of
 * more. A tool the agent asked for (pcp_request_tools) is only shown
 * there, as one the owner may tick; nothing the agent wrote adds one. The
 * owner's save adds what they ticked to the agent's picks (the same list
 * as Settings → AI agent), never removes one, and the request is reviewed
 * again by the caller, with them.
 */

export type ReviewToolChoices = {
  /** The tools it could be given for this request, by server. */
  servers: Array<{
    serverId: string
    serverName: string
    slug: string
    tools: Array<{
      name: string
      title: string | null
      /** The start of its description, for the search box. */
      description: string
    }>
  }>
  /** "<server id>/<tool>" of the ones it has. */
  given: string[]
}

/** The start of a description the owner's search box matches on. */
const SEARCHED_DESCRIPTION_CHARS = 300

/** The tools the request's page offers to give the agent; null with no agent. */
export async function reviewToolChoices(
  ctx: VaultContext,
  requestId: string,
): Promise<ReviewToolChoices | null> {
  const config = await readAgentConfig(ctx)

  if (!reviewsOn(config)) {
    return null
  }

  const row = await db().permissionRequest.findFirst({
    where: { id: requestId, vaultId: ctx.vaultId },
    select: { tokenId: true },
  })

  if (!row) {
    return null
  }

  const entries = await agentCatalogue(ctx, row.tokenId, {
    webSearch: (await readWebSearchConfig(ctx)) !== null,
  })
  const picked = new Set(
    config.features.reviewRequests.tools.map(
      (pick) => `${pick.serverId}/${pick.tool}`,
    ),
  )
  const servers = new Map<string, ReviewToolChoices["servers"][number]>()

  for (const entry of entries) {
    const server = servers.get(entry.serverId) ?? {
      serverId: entry.serverId,
      serverName: entry.serverName,
      slug: entry.slug,
      tools: [],
    }
    server.tools.push({
      name: entry.tool,
      title: entry.title,
      description: oneLine(entry.description).slice(
        0,
        SEARCHED_DESCRIPTION_CHARS,
      ),
    })
    servers.set(entry.serverId, server)
  }

  return {
    servers: [...servers.values()],
    given: entries
      .filter((entry) => picked.has(entry.key))
      .map((entry) => entry.key),
  }
}

/**
 * The owner's save on a request's page: the ticked tools ("<server
 * id>/<tool>"), each one the agent could be given for this request now,
 * added to its picks. The picks it added; throws a message for the owner.
 */
export async function grantReviewTools(
  ctx: VaultContext,
  requestId: string,
  keys: string[],
): Promise<AgentToolPick[]> {
  const config = await readAgentConfig(ctx)

  if (!reviewsOn(config)) {
    throw invalid("Your AI agent does not review requests now.")
  }

  const row = await db().permissionRequest.findFirst({
    where: { id: requestId, vaultId: ctx.vaultId },
    select: { tokenId: true, status: true, expiresAt: true },
  })

  if (!row) {
    throw notFound("That request")
  }

  if (!isOpen(row)) {
    throw invalid("This request no longer waits for you.")
  }

  const wanted = [...new Set(keys)]

  if (wanted.length === 0) {
    throw invalid("Tick the tools to give your agent.")
  }

  const entries = new Map(
    (
      await agentCatalogue(ctx, row.tokenId, {
        webSearch: (await readWebSearchConfig(ctx)) !== null,
      })
    ).map((entry) => [entry.key, entry]),
  )
  const feature = config.features.reviewRequests
  const picked = new Set(
    feature.tools.map((pick) => `${pick.serverId}/${pick.tool}`),
  )
  const added: AgentToolPick[] = []

  for (const key of wanted) {
    const entry = entries.get(key)

    if (!entry) {
      throw invalid(
        "One of those tools is not one your agent can be given for this request now: reload the page.",
      )
    }

    if (!picked.has(key)) {
      added.push({ serverId: entry.serverId, tool: entry.tool })
    }
  }

  if (feature.tools.length + added.length > AGENT_MAX_TOOLS) {
    throw invalid(
      `Your agent may have at most ${AGENT_MAX_TOOLS} tools: take some away on Settings → AI agent first.`,
    )
  }

  if (added.length > 0) {
    await writeAgentConfig(ctx, {
      ...config,
      features: {
        ...config.features,
        reviewRequests: {
          ...feature,
          tools: await checkAgentTools(ctx, [...feature.tools, ...added]),
        },
      },
    })
  }

  return added
}
