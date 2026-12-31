import { requireLiveToken } from "../api-tokens"
import type { ToolLevel } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, notFound } from "../errors"
import { decisionsFor } from "../permission-rules"
import { getPermissionView, type PermissionView } from "../permissions"
import { openServer } from "../server-meta"
import { readGrouping } from "../tool-groups/rows"
import { effectiveLevel, loadToolAccess, setToolAccess } from "../tool-access"
import { toolTier } from "../tool-tiers"
import { readAgentConfig, reviewsOn } from "./config"
import { AGENT_MAX_INSTRUCTIONS_CHARS } from "./limits"
import { cleanInstructions, readToolRule, writeToolRule } from "./tool-rules"

/**
 * A tool call's review as a standing rule, on the request's page (#252):
 * the owner's instructions to their agent for the tool, and Agent
 * approves for the asking token, in one save. A review may have suggested
 * the instructions; they are written only as the owner leaves them in the
 * box and saves, and the level only by their press: nothing the agent
 * wrote writes either. Beside it, the switch for the agent's reviews of the
 * tool (#254): off at one press, whatever the review says or whether one
 * runs; back on only by the owner's press too.
 */

export type ReviewRule = {
  serverId: string
  tool: string
  /** "<server>/<tool>", as the page names it. */
  label: string
  tokenName: string
  /** The owner's instructions for the tool now; null for none. */
  instructions: string | null
  /** The agent reviews the tool's calls (#254). */
  review: boolean
  /** The level the asking token has for the tool now. */
  level: ToolLevel
  /**
   * The tool's level depends on an argument (#232): the agent never
   * approves its calls by itself (permission-cover.ts agentCovers), so
   * Agent approves is not offered.
   */
  grouped: boolean
  /**
   * The page may show the agent's suggestion to always allow the tool: the
   * request offers Always allow for the tool itself (not for a group or a
   * folder), which the token does not have yet, and the tool is not
   * Destructive, whatever the agent made of it.
   */
  alwaysOffered: boolean
  /** The longest instructions it keeps. */
  maxChars: number
}

/** The rule a request's page offers, for a tool call; null otherwise. */
export async function reviewRuleFor(
  ctx: VaultContext,
  view: PermissionView,
): Promise<ReviewRule | null> {
  if (view.kind !== "call" || !view.serverId) {
    return null
  }

  const [rule, stored, grouping, tier, server] = await Promise.all([
    readToolRule(ctx, view.serverId, view.tool),
    loadToolAccess(ctx, view.tokenId),
    readGrouping(ctx, view.serverId, view.tool),
    toolTier(ctx, view.serverId, view.tool),
    db().mcpServer.findFirst({
      where: { id: view.serverId, vaultId: ctx.vaultId },
    }),
  ])
  const level = effectiveLevel(stored, view.serverId, view.tool)
  // Answers for a group or a folder carry its name in their label.
  const plainAlways = decisionsFor("call").find(
    (decision) => decision.value === "always",
  )?.label

  return {
    serverId: view.serverId,
    tool: view.tool,
    label: `${server ? openServer(ctx, server).slug : (view.serverName ?? "?")}/${view.tool}`,
    tokenName: view.tokenName,
    instructions: rule.instructions,
    review: rule.review,
    level,
    grouped: grouping !== null,
    alwaysOffered:
      grouping === null &&
      (level === "ask" || level === "agent") &&
      tier !== "destructive" &&
      view.decisions.some(
        (decision) =>
          decision.value === "always" && decision.label === plainAlways,
      ),
    maxChars: AGENT_MAX_INSTRUCTIONS_CHARS,
  }
}

/**
 * The owner's save on a request's page: the tool's instructions as they
 * left them (empty clears them), and with `agentApproves` the asking
 * token's own level for the tool at Agent approves. Answers whether the
 * request still waits, for the caller to take the decision the agent made
 * (review.ts applyReview) or have it reviewed again.
 */
export async function saveReviewRule(
  ctx: VaultContext,
  requestId: string,
  input: { instructions: string; agentApproves: boolean; publicUrl: string },
): Promise<{ pending: boolean }> {
  const view = await getPermissionView(ctx, requestId, {
    publicUrl: input.publicUrl,
  })

  if (!view) {
    throw notFound("That request")
  }

  if (view.kind !== "call" || !view.serverId) {
    throw invalid("Instructions for your agent are kept for a tool's calls.")
  }

  // Checked before anything is written.
  const instructions = cleanInstructions(input.instructions)

  if (input.agentApproves) {
    if (!reviewsOn(await readAgentConfig(ctx))) {
      throw invalid(
        "Agent approves needs your AI agent reviewing requests: set it up on Settings → AI agent.",
      )
    }

    if (await readGrouping(ctx, view.serverId, view.tool)) {
      throw invalid(
        "This tool's level depends on an argument, so your agent never approves its calls by itself.",
      )
    }

    await requireLiveToken(ctx, view.tokenId)
  }

  // Agent approves is the owner's word that the agent reviews the tool.
  await writeToolRule(ctx, view.serverId, view.tool, {
    instructions,
    ...(input.agentApproves ? { review: true } : {}),
  })

  if (input.agentApproves) {
    await setToolAccess(ctx, view.tokenId, view.serverId, view.tool, "agent")
  }

  return { pending: view.status === "pending" }
}

/**
 * The owner's switch for the agent's reviews of a request's tool (#254),
 * on its page: off always, at once, with nothing asked; on by the same
 * press. Answers whether the request still waits, for the caller to have
 * it reviewed now that reviews are on.
 */
export async function setRequestToolReview(
  ctx: VaultContext,
  requestId: string,
  input: { review: boolean; publicUrl: string },
): Promise<{ pending: boolean; serverId: string; tool: string }> {
  const view = await getPermissionView(ctx, requestId, {
    publicUrl: input.publicUrl,
  })

  if (!view) {
    throw notFound("That request")
  }

  if (view.kind !== "call" || !view.serverId) {
    throw invalid("Your agent's reviews are switched per tool.")
  }

  await writeToolRule(ctx, view.serverId, view.tool, { review: input.review })
  return {
    pending: view.status === "pending",
    serverId: view.serverId,
    tool: view.tool,
  }
}
