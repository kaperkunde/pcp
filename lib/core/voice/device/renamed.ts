import type { Prisma } from "@/lib/generated/prisma/client"

import { renameToolRule } from "../../agent/tool-rules"
import type { VaultContext } from "../../context"
import { db } from "../../db"
import {
  levelNameKeys,
  sealedLevelName,
  type LevelTable,
} from "../../level-names"
import { renameGrouping } from "../../tool-groups/rows"
import {
  readToolAbout,
  sealedToolAbout,
  TOOL_ABOUT_SELECT,
  toolNameWhere,
} from "../../tool-rows"
import { LEVELS_TRANSACTION } from "../../tool-access"
import { CALL_LOG_TOOL, SESSION_LOG_TOOL } from "./names"

/**
 * What the owner set for a phone's session log under its former name, under
 * its new one: the levels of every token and group and for all tokens, what
 * they allowed for a while, its tier, its groups, their AI agent's
 * instructions, their own description (on the tool's row, which stays the
 * same row) and requests that still wait. Each goes by a hash of the name, so
 * only a request, which holds the vault's key, can move them; a migration
 * cannot. What is there under the new name already stays as it is.
 */

type Tx = Prisma.TransactionClient

/** Whether the phone's tools still have the former name. */
export async function hasFormerName(
  ctx: VaultContext,
  serverId: string,
): Promise<boolean> {
  return (
    (await db().mcpTool.count({
      where: toolNameWhere(ctx, serverId, CALL_LOG_TOOL),
    })) > 0
  )
}

export async function takeNewName(
  ctx: VaultContext,
  serverId: string,
): Promise<void> {
  const old = { in: levelNameKeys(ctx, serverId, CALL_LOG_TOOL) }
  const where = { serverId, toolName: old }
  const named = (table: LevelTable, owner: string) => {
    const { key, sealed } = sealedLevelName(
      ctx,
      table,
      owner,
      serverId,
      SESSION_LOG_TOOL,
    )
    return { toolName: key, sealed }
  }

  await db().$transaction(async (tx) => {
    await renameRow(ctx, tx, serverId)

    for (const row of await tx.vaultToolAccess.findMany({ where })) {
      const { toolName, sealed } = named("vault_tool_access", serverId)
      await tx.vaultToolAccess.upsert({
        where: { serverId_toolName: { serverId, toolName } },
        create: { ...row, toolName, sealed },
        update: {},
      })
    }
    await tx.vaultToolAccess.deleteMany({ where })

    for (const row of await tx.apiTokenToolAccess.findMany({ where })) {
      const { tokenId } = row
      const { toolName, sealed } = named(
        "api_token_tool_access",
        `${tokenId}:${serverId}`,
      )
      await tx.apiTokenToolAccess.upsert({
        where: { tokenId_serverId_toolName: { tokenId, serverId, toolName } },
        create: { ...row, toolName, sealed },
        update: {},
      })
    }
    await tx.apiTokenToolAccess.deleteMany({ where })

    for (const row of await tx.apiTokenToolAllowance.findMany({ where })) {
      const { tokenId } = row
      const { toolName, sealed } = named(
        "api_token_tool_allowance",
        `${tokenId}:${serverId}`,
      )
      await tx.apiTokenToolAllowance.upsert({
        where: { tokenId_serverId_toolName: { tokenId, serverId, toolName } },
        create: { ...row, toolName, sealed },
        update: {},
      })
    }
    await tx.apiTokenToolAllowance.deleteMany({ where })

    for (const row of await tx.apiTokenSessionAllowance.findMany({ where })) {
      const { tokenId, session } = row
      const { toolName, sealed } = named(
        "api_token_session_allowance",
        `${tokenId}:${session}:${serverId}`,
      )
      await tx.apiTokenSessionAllowance.upsert({
        where: {
          tokenId_session_serverId_toolName: {
            tokenId,
            session,
            serverId,
            toolName,
          },
        },
        create: { ...row, toolName, sealed },
        update: {},
      })
    }
    await tx.apiTokenSessionAllowance.deleteMany({ where })

    // A phone has no definition: its tier is on the server.
    for (const { id } of await tx.toolTier.findMany({
      where,
      select: { id: true },
    })) {
      const data = named("tool_tier", id)
      const there = await tx.toolTier.count({
        where: { serverId, toolName: data.toolName },
      })

      await (there > 0
        ? tx.toolTier.delete({ where: { id } })
        : tx.toolTier.update({ where: { id }, data }))
    }

    for (const { id } of await tx.permissionRequest.findMany({
      where: { ...where, kind: "call", status: "pending" },
      select: { id: true },
    })) {
      const { toolName, sealed } = named("permission_request", `${id}:tool`)
      await tx.permissionRequest.update({
        where: { id },
        data: { toolName, toolSealed: sealed },
      })
    }

    await renameGrouping(ctx, serverId, CALL_LOG_TOOL, SESSION_LOG_TOOL, tx)
    await renameToolRule(ctx, serverId, CALL_LOG_TOOL, SESSION_LOG_TOOL, tx)
  }, LEVELS_TRANSACTION)
}

/** The tool's row under its new name: its id and the owner's words stay. */
async function renameRow(
  ctx: VaultContext,
  tx: Tx,
  serverId: string,
): Promise<void> {
  const row = await tx.mcpTool.findFirst({
    where: toolNameWhere(ctx, serverId, CALL_LOG_TOOL),
    select: TOOL_ABOUT_SELECT,
  })
  const there = await tx.mcpTool.count({
    where: toolNameWhere(ctx, serverId, SESSION_LOG_TOOL),
  })

  if (row && there === 0) {
    await tx.mcpTool.update({
      where: { id: row.id },
      data: sealedToolAbout(ctx, row.id, serverId, {
        ...readToolAbout(ctx, row),
        name: SESSION_LOG_TOOL,
      }),
    })
  }
}
