import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { invalid, notFound } from "../errors"
import { newId } from "../ids"
import { byServerName, openServer } from "../server-meta"
import { findTool, toolNameKey } from "../tool-rows"
import { AGENT_MAX_INSTRUCTIONS_CHARS, AGENT_MAX_TOOL_RULES } from "./limits"
import { HIDDEN } from "./text"

/**
 * The owner's instructions to their AI agent for one tool (#252): what is
 * fine to approve and what to flag, read by every review of a call of the
 * tool, from any token, whether the tool is at Agent approves or Ask. They
 * are the owner's own text: written only from the owner's pages (Settings
 * → AI agent, a token's tool row, a request's page, where a review may
 * have filled them in for the owner to edit), never by a review or an
 * assistant. Sealed under the vault key with the row's id as associated
 * data; the tool found by a keyed hash of its name, bound to its server.
 */

type Sealed = { tool: string; instructions: string }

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
      ? { tool: parsed.tool, instructions: parsed.instructions }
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

/** The owner's instructions for one tool, or null for none. */
export async function readToolInstructions(
  ctx: VaultContext,
  serverId: string,
  tool: string,
): Promise<string | null> {
  const row = await db().agentToolRule.findFirst({
    where: {
      vaultId: ctx.vaultId,
      serverId,
      nameKey: toolNameKey(ctx, serverId, tool),
    },
  })
  const opened = row ? open(ctx, row) : null

  return opened && opened.tool === tool ? opened.instructions : null
}

export type ToolInstructions = {
  serverId: string
  tool: string
  instructions: string
}

/** Every tool's instructions in the vault, for the owner's pages. */
export async function listToolInstructions(
  ctx: VaultContext,
): Promise<ToolInstructions[]> {
  const rows = await db().agentToolRule.findMany({
    where: { vaultId: ctx.vaultId },
  })

  return rows.flatMap((row) => {
    const opened = open(ctx, row)
    return opened ? [{ serverId: row.serverId, ...opened }] : []
  })
}

export type ShownInstructions = ToolInstructions & {
  /** "<server's short name>/<tool>". */
  label: string
  serverName: string
}

/** Every tool's instructions with its server's names, for Settings. */
export async function listShownInstructions(
  ctx: VaultContext,
): Promise<ShownInstructions[]> {
  const rules = await listToolInstructions(ctx)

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
 * The owner's save of one tool's instructions; empty removes them. The
 * tool must be one of the vault's servers' now.
 */
export async function writeToolInstructions(
  ctx: VaultContext,
  serverId: string,
  tool: string,
  text: string,
): Promise<void> {
  const instructions = cleanInstructions(text)
  const server = await db().mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId },
    select: { id: true },
  })

  if (!server || !(await findTool(ctx, serverId, tool))) {
    throw notFound("That tool")
  }

  const nameKey = toolNameKey(ctx, serverId, tool)
  const existing = await db().agentToolRule.findFirst({
    where: { vaultId: ctx.vaultId, serverId, nameKey },
    select: { id: true },
  })

  if (!instructions) {
    if (existing) {
      await db().agentToolRule.delete({ where: { id: existing.id } })
    }
    return
  }

  const id = existing?.id ?? newId()
  const sealed = asBytes(
    encryptString(
      ctx.dek,
      JSON.stringify({ tool, instructions } satisfies Sealed),
      aad(id),
    ),
  )

  if (existing) {
    await db().agentToolRule.update({ where: { id }, data: { sealed } })
    return
  }

  if (
    (await db().agentToolRule.count({ where: { vaultId: ctx.vaultId } })) >=
    AGENT_MAX_TOOL_RULES
  ) {
    throw invalid(
      `Your agent keeps instructions for at most ${AGENT_MAX_TOOL_RULES} tools: clear some on Settings → AI agent first.`,
    )
  }

  await db().agentToolRule.create({
    data: { id, vaultId: ctx.vaultId, serverId, nameKey, sealed },
  })
}
