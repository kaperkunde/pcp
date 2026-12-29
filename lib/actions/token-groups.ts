"use server"

import { invalid } from "@/lib/core/errors"
import {
  createTokenGroup,
  deleteTokenGroup,
  followGroupLevel,
  followGroupReach,
  isOwnPart,
  joinTokenGroup,
  leaveTokenGroup,
  shareWithGroup,
  type LevelTarget,
} from "@/lib/core/token-groups"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { revalidateTokenPages } from "@/lib/server/revalidate-tokens"
import { requireContext } from "@/lib/server/session"

/**
 * Groups of assistants that share one set of permissions
 * (lib/core/token-groups.ts): the owner's alone. A group's permissions are
 * set through the same actions as a token's, with the group's id.
 */

export type CreateGroupResult = ActionState<{ id: string }>

export async function createTokenGroupAction(
  _previous: CreateGroupResult,
  formData: FormData,
): Promise<CreateGroupResult> {
  const ctx = await requireContext()
  const result = await guarded(() =>
    createTokenGroup(ctx, {
      name: field(formData, "name"),
      baseId: field(formData, "base"),
    }),
  )

  revalidateTokenPages()
  return result
}

export async function joinTokenGroupAction(
  tokenId: string,
  groupId: string,
): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await joinTokenGroup(ctx, String(tokenId), String(groupId))
    return {}
  })

  revalidateTokenPages()
  return result
}

export async function leaveTokenGroupAction(
  tokenId: string,
): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await leaveTokenGroup(ctx, String(tokenId))
    return {}
  })

  revalidateTokenPages()
  return result
}

export async function deleteTokenGroupAction(id: string): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await deleteTokenGroup(ctx, String(id))
    return {}
  })

  revalidateTokenPages()
  return result
}

/** "Use the group's" on servers, skills or a switch a token has of its own. */
export async function followGroupReachAction(
  tokenId: string,
  part: string,
): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    if (!isOwnPart(part)) {
      throw invalid("Pick one of the differences shown.")
    }

    await followGroupReach(ctx, String(tokenId), part)
    return {}
  })

  revalidateTokenPages()
  return result
}

/** "Use the group's" on a level a token has of its own. */
export async function followGroupLevelAction(
  tokenId: string,
  target: LevelTarget,
): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await followGroupLevel(ctx, String(tokenId), checked(target))
    return {}
  })

  revalidateTokenPages()
  return result
}

/** "Share with the group" on a level a token has of its own. */
export async function shareWithGroupAction(
  tokenId: string,
  target: LevelTarget,
): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await shareWithGroup(ctx, String(tokenId), checked(target))
    return {}
  })

  revalidateTokenPages()
  return result
}

/** What the page sent, as text: an action's arguments are typed only here. */
function checked(target: LevelTarget): LevelTarget {
  switch (target?.kind) {
    case "tool":
      return {
        kind: "tool",
        serverId: String(target.serverId),
        tool: String(target.tool),
      }
    case "tool_group":
    case "exit":
      return { kind: target.kind, id: String(target.id) }
    case "method":
    case "site":
      return { kind: target.kind, key: String(target.key) }
    case "private":
      return { kind: "private" }
    case "folder":
      return {
        kind: "folder",
        storeId: String(target.storeId),
        path: String(target.path),
      }
    case "script":
      return { kind: "script", site: String(target.site) }
    default:
      throw invalid("Pick one of the levels shown.")
  }
}
