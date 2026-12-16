import type { ToolAccess } from "../constants"
import type { VaultContext } from "../context"
import { effectiveAccess, loadToolAccess } from "../tool-access"

import { withLevels, type GatewayGrouping } from "./decide"
import { loadGroupLevels, readGrouping } from "./rows"

/**
 * A tool's grouping as one token meets it, with the tool's own level for the
 * token (its own, else all tokens', else ask): for a call that is not the
 * gateway's own, a wrapper's program calling it on the owner's approval
 * (wrappers/run.ts), where no catalogue of the token's levels is loaded.
 * Null when the tool has no grouping.
 */
export async function groupingFor(
  ctx: VaultContext,
  tokenId: string,
  serverId: string,
  tool: string,
): Promise<{ grouping: GatewayGrouping; base: ToolAccess } | null> {
  const grouping = await readGrouping(ctx, serverId, tool)

  if (!grouping) {
    return null
  }

  const [levels, stored] = await Promise.all([
    loadGroupLevels(ctx, tokenId),
    loadToolAccess(ctx, tokenId),
  ])

  return {
    grouping: withLevels(grouping, levels),
    base: effectiveAccess(stored, serverId, tool),
  }
}
