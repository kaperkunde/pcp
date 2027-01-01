import type { Prisma } from "@/lib/generated/prisma/client"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { invalid, notFound } from "../errors"
import { newId } from "../ids"
import { openRequestTool } from "../level-names"
import { byServerName, openServer } from "../server-meta"
import { findTool, toolNameKey } from "../tool-rows"
import { AGENT_MAX_INSTRUCTIONS_CHARS, AGENT_MAX_TOOL_RULES } from "./limits"
import { HIDDEN } from "./text"

/**
 * The owner's rule for their AI agent and one tool: their instructions
 * (#252), what is fine to approve and what to flag, read by every review
 * of a call of the tool, from any token, whether the tool is at Agent
 * approves or Ask; and whether the agent reviews its calls at all
 * (auto-review, #254: on unless the owner turned it off). Both are the
 * owner's: written only from the owner's pages (Settings → AI agent, a
 * token's tool row, a request's page, where a review may have filled them
 * in or suggested turning reviews off) or by their save of an assistant's
 * proposal (propose_tool_access), never by a review or an assistant.
 * Sealed under the vault key with the row's id as associated data; the
 * tool found by a keyed hash of its name, bound to its server. A tool with
 * no instructions and reviews on has no row.
 */

type Client = Prisma.TransactionClient | ReturnType<typeof db>

type Sealed = { tool: string; instructions: string; review?: boolean }

/** One tool's rule: no row reads as no instructions, reviewed. */
export type ToolRule = { instructions: string | null; review: boolean }

function aad(id: string): string {
  return `agent_tool_rule:${id}`
}

function open(
  ctx: VaultContext,
  row: { id: string; sealed: Uint8Array },
): Sealed | null {
  try {
    const parsed = JSON.parse(
      decryptString(ctx.dek, Buffer.from(row.sealed), aad(row.id)),
    ) as Partial<Sealed>

    return typeof parsed.tool === "string" &&
      typeof parsed.instructions === "string"
      ? {
          tool: parsed.tool,
          instructions: parsed.instructions,
          // Absent from a rule made before #254: reviewed.
          review: parsed.review !== false,
        }
      : null
  } catch {
    return null
  }
}

/**
 * Instructions as the owner saves them: characters that do not show on
 * screen taken out (a review may have written some), Windows line ends
 * made plain, trimmed; refused past the limit rather than cut.
 */
export function cleanInstructions(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(HIDDEN, "").trim()

  if (clean.length > AGENT_MAX_INSTRUCTIONS_CHARS) {
    throw invalid(
      `Keep the instructions under ${AGENT_MAX_INSTRUCTIONS_CHARS} characters.`,
    )
  }

  return clean
}

async function ruleRow(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  client: Client = db(),
) {
  const row = await client.agentToolRule.findFirst({
    where: {
      vaultId: ctx.vaultId,
      serverId,
      nameKey: toolNameKey(ctx, serverId, tool),
    },
  })
  const opened = row ? open(ctx, row) : null

  return row && opened && opened.tool === tool ? { row, opened } : null
}

/** The owner's rule for one tool. */
export async function readToolRule(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<ToolRule> {
  const found = await ruleRow(ctx, serverId, tool)

  return {
    instructions: found?.opened.instructions || null,
    review: found?.opened.review !== false,
  }
}

/** The owner's instructions for one tool, or null for none. */
export async function readToolInstructions(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<string | null> {
  return (await readToolRule(ctx, serverId, tool)).instructions
}

/** Whether the agent reviews this tool's calls (#254). */
export async function toolReviewOn(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<boolean> {
  return (await readToolRule(ctx, serverId, tool)).review
}

export type ToolInstructions = {
  serverId: string
  tool: string
  /** "" for none. */
  instructions: string
  review: boolean
}

/** Every tool's rule in the vault, for the owner's pages. */
export async function listToolRules(
  ctx: VaultContext,
): Promise<ToolInstructions[]> {
  const rows = await db().agentToolRule.findMany({
    where: { vaultId: ctx.vaultId },
  })

  return rows.flatMap((row) => {
    const opened = open(ctx, row)
    return opened
      ? [
          {
            serverId: row.serverId,
            tool: opened.tool,
            instructions: opened.instructions,
            review: opened.review !== false,
          },
        ]
      : []
  })
}

/** The tools with instructions, for the owner's pages. */
export async function listToolInstructions(
  ctx: VaultContext,
): Promise<ToolInstructions[]> {
  return (await listToolRules(ctx)).filter((rule) => rule.instructions)
}

/**
 * Of these waiting requests, the tool calls whose tool the owner turned
 * auto-review off for (#254), by id: the agent leaves them alone.
 */
export async function unreviewedRequests(
  ctx: VaultContext,
  rows: Array<{
    id: string
    kind: string
    serverId: string | null
    toolName: string
    toolSealed: Uint8Array | null
  }>,
): Promise<Set<string>> {
  const off = new Set(
    (await listToolRules(ctx))
      .filter((rule) => !rule.review)
      .map((rule) => `${rule.serverId}/${rule.tool}`),
  )

  if (off.size === 0) {
    return new Set()
  }

  return new Set(
    rows
      .filter(
        (row) =>
          row.kind === "call" &&
          row.serverId !== null &&
          off.has(`${row.serverId}/${openRequestTool(ctx, row)}`),
      )
      .map((row) => row.id),
  )
}

export type ShownInstructions = ToolInstructions & {
  /** "<server's short name>/<tool>". */
  label: string
  serverName: string
}

/** Every tool's rule with its server's names, for Settings. */
export async function listShownInstructions(
  ctx: VaultContext,
): Promise<ShownInstructions[]> {
  const rules = await listToolRules(ctx)

  if (rules.length === 0) {
    return []
  }

  const servers = (
    await db().mcpServer.findMany({
      where: {
        vaultId: ctx.vaultId,
        id: { in: [...new Set(rules.map((rule) => rule.serverId))] },
      },
    })
  )
    .map((row) => openServer(ctx, row))
    .sort(byServerName)
  const order = new Map(servers.map((server, index) => [server.id, index]))
  const byId = new Map(servers.map((server) => [server.id, server]))

  return rules
    .flatMap((rule) => {
      const server = byId.get(rule.serverId)
      return server
        ? [
            {
              ...rule,
              label: `${server.slug}/${rule.tool}`,
              serverName: server.name,
            },
          ]
        : []
    })
    .sort(
      (a, b) =>
        (order.get(a.serverId) ?? 0) - (order.get(b.serverId) ?? 0) ||
        (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0),
    )
}

/**
 * The owner's save of one tool's rule: what `change` names, the rest kept.
 * Empty instructions clear them; a tool with none and reviews on keeps no
 * row. The tool must be one of the vault's servers' now.
 */
export async function writeToolRule(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  change: { instructions?: string; review?: boolean },
  client: Client = db(),
): Promise<void> {
  const instructions =
    change.instructions === undefined
      ? undefined
      : cleanInstructions(change.instructions)
  const server = await client.mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId },
    select: { id: true },
  })

  if (!server || !(await findTool(ctx, serverId, tool, client))) {
    throw notFound("That tool")
  }

  const found = await ruleRow(ctx, serverId, tool, client)
  const next: Sealed = {
    tool,
    instructions: instructions ?? found?.opened.instructions ?? "",
    review: change.review ?? found?.opened.review !== false,
  }
  const existing =
    found?.row ??
    (await client.agentToolRule.findFirst({
      where: {
        vaultId: ctx.vaultId,
        serverId,
        nameKey: toolNameKey(ctx, serverId, tool),
      },
      select: { id: true },
    }))

  if (!next.instructions && next.review) {
    if (existing) {
      await client.agentToolRule.delete({ where: { id: existing.id } })
    }
    return
  }

  const id = existing?.id ?? newId()
  const sealed = asBytes(
    encryptString(
      ctx.dek,
      JSON.stringify(next.review ? { ...next, review: undefined } : next),
      aad(id),
    ),
  )

  if (existing) {
    await client.agentToolRule.update({ where: { id }, data: { sealed } })
    return
  }

  if (
    (await client.agentToolRule.count({ where: { vaultId: ctx.vaultId } })) >=
    AGENT_MAX_TOOL_RULES
  ) {
    throw invalid(
      `Your agent keeps rules for at most ${AGENT_MAX_TOOL_RULES} tools: clear some on Settings → AI agent first.`,
    )
  }

  await client.agentToolRule.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      serverId,
      nameKey: toolNameKey(ctx, serverId, tool),
      sealed,
    },
  })
}

/** The owner's save of one tool's instructions; empty removes them. */
export async function writeToolInstructions(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  text: string,
): Promise<void> {
  await writeToolRule(ctx, serverId, tool, { instructions: text })
}

/**
 * Turns the agent's reviews of one tool's calls on or off (#254). Off is
 * always the owner's to choose, whether the agent is set up or not.
 */
export async function setToolReview(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  review: boolean,
): Promise<void> {
  await writeToolRule(ctx, serverId, tool, { review })
}

/** A tool's rule under the tool's new name; one it has there already stays. */
export async function renameToolRule(
  ctx: VaultContext,
  serverId: string,
  from: string,
  to: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const found = await ruleRow(ctx, serverId, from, tx)

  if (!found) {
    return
  }

  const { id } = found.row

  if (await ruleRow(ctx, serverId, to, tx)) {
    await tx.agentToolRule.delete({ where: { id } })
    return
  }

  const { instructions, review } = found.opened
  const next: Sealed = {
    tool: to,
    instructions,
    ...(review === false ? { review } : {}),
  }
  await tx.agentToolRule.update({
    where: { id },
    data: {
      nameKey: toolNameKey(ctx, serverId, to),
      sealed: asBytes(encryptString(ctx.dek, JSON.stringify(next), aad(id))),
    },
  })
}
