"use server"

import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { revalidatePath } from "next/cache"

import { endAllowance } from "@/lib/core/allowances"
import {
  createApiToken,
  deleteApiToken,
  requireLiveToken,
  revivesToken,
  revokeApiToken,
  setTokenClientProfile,
  setVoiceKeys,
  updateApiToken,
} from "@/lib/core/api-tokens"
import {
  keepOwnInstructions,
  saveTokenInstructions,
  takeSuggestedInstructions,
} from "@/lib/core/instructions"
import {
  copyTokenAccess,
  parseToolAccess,
  parseToolLevel,
  setServerToolAccess,
  setToolAccess,
  setToolAccessShared,
} from "@/lib/core/tool-access"
import {
  setGroupLevelShared,
  writeGroupLevel,
} from "@/lib/core/tool-groups/rows"
import { endKnockTrust } from "@/lib/core/voice/knock-trust"
import {
  type ActionState,
  field,
  fields,
  guarded,
} from "@/lib/server/action-state"
import { confirmOwner } from "@/lib/server/password-attempts"
import { revalidateTokenPages } from "@/lib/server/revalidate-tokens"
import { requireContext, requireSession } from "@/lib/server/session"

export type CreateTokenResult = ActionState<{ token: string; id: string }>

export type UpdateTokenResult = ActionState<{ message: string }>

const DAY_MS = 24 * 60 * 60 * 1000

export async function createTokenAction(
  _previous: CreateTokenResult,
  formData: FormData,
): Promise<CreateTokenResult> {
  const session = await requireSession()
  const expiresIn = field(formData, "expiresIn")
  const days = expiresIn ? Number(expiresIn) : 0

  const result = await guarded(async () => {
    // A token is a lasting copy of the vault key: the session alone is not
    // enough to make one.
    await confirmOwner(session, formData)

    return createApiToken(session.ctx, {
      name: field(formData, "name"),
      allowAllServers: field(formData, "access") !== "selected",
      serverIds: fields(formData, "serverIds"),
      manageEndpoints: field(formData, "manageEndpoints") === "on",
      keepMemories: field(formData, "keepMemories") === "on",
      webFetch: field(formData, "webFetch") === "on",
      runCode: field(formData, "runCode") === "on",
      manageWrappers: field(formData, "manageWrappers") === "on",
      shareFiles: field(formData, "shareFiles") === "on",
      builtinTools: fields(formData, "builtinTools"),
      expiresAt:
        days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null,
    })
  })

  revalidateTokenPages()

  return result
}

export async function revokeTokenAction(id: string): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await revokeApiToken(ctx, id)
    return {}
  })

  revalidateTokenPages()

  return result
}

export async function deleteTokenAction(id: string): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await deleteApiToken(ctx, id)
    return {}
  })

  revalidateTokenPages()

  return result
}

/**
 * Name, servers, how PCP asks and expiry of an existing token. A new expiry
 * for one that has expired brings it back, so that asks for the owner
 * (password or Touch ID), as making a token does; the rest takes a session.
 */
export async function updateTokenAction(
  _previous: UpdateTokenResult,
  formData: FormData,
): Promise<UpdateTokenResult> {
  const session = await requireSession()
  const id = field(formData, "id")
  const expiresIn = field(formData, "expiresIn")
  const days = Number(expiresIn)
  const expiresAt =
    expiresIn === "keep"
      ? undefined
      : days > 0
        ? new Date(Date.now() + days * DAY_MS)
        : null

  const result = await guarded(async () => {
    const reviving = revivesToken(
      await requireLiveToken(session.ctx, id),
      expiresAt,
    )

    if (reviving) {
      await confirmOwner(session, formData)
    }

    const input = {
      name: field(formData, "name"),
      allowAllServers: field(formData, "access") !== "selected",
      serverIds: fields(formData, "serverIds"),
      manageEndpoints: field(formData, "manageEndpoints") === "on",
      keepMemories: field(formData, "keepMemories") === "on",
      webFetch: field(formData, "webFetch") === "on",
      runCode: field(formData, "runCode") === "on",
      manageWrappers: field(formData, "manageWrappers") === "on",
      shareFiles: field(formData, "shareFiles") === "on",
      builtinTools: fields(formData, "builtinTools"),
      expiresAt,
    }
    await updateApiToken(session.ctx, id, input, { ownerConfirmed: reviving })

    return { message: "Saved." }
  })

  revalidateTokenPages()

  return result
}

/**
 * "Share voice keys with this phone", the switch on a phone's page. On lets
 * PCP hand the phone the voice provider's key, so it takes the owner, not
 * only their session; off is at once.
 */
export async function setVoiceKeysAction(
  _previous: UpdateTokenResult,
  formData: FormData,
): Promise<UpdateTokenResult> {
  const session = await requireSession()
  const id = field(formData, "id")
  const on = field(formData, "voiceKeys") === "on"

  const result = await guarded(async () => {
    if (on) {
      await confirmOwner(session, formData)
    }

    await setVoiceKeys(session.ctx, id, on)

    return {
      message: on
        ? "This phone gets your voice keys."
        : "This phone may still hold a copy. To end it for certain, replace the key at the provider.",
    }
  })

  revalidateTokenPages()

  return result
}

/** Takes a phone's knocks away again; only the phone can ask for them anew. */
export async function endKnockTrustAction(
  id: string,
): Promise<UpdateTokenResult> {
  const { ctx } = await requireSession()

  const result = await guarded(async () => {
    await endKnockTrust(ctx, id)

    return { message: "Knocks on this phone approve nothing any more." }
  })

  revalidateTokenPages()

  return result
}

/** Where a token's instructions show: its Advanced page and the notice's. */
function revalidateInstructions(id: string) {
  revalidatePath(`/tokens/${id}/advanced`)
  revalidatePath("/tokens/instructions")
}

/**
 * The owner's instructions for an assistant, from the editor on its
 * Advanced page, or (`merged`) the merge with PCP's newer suggestion.
 */
export async function saveInstructionsAction(
  _previous: UpdateTokenResult,
  formData: FormData,
): Promise<UpdateTokenResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")

  const result = await guarded(async () => {
    await saveTokenInstructions(ctx, id, field(formData, "instructions"), {
      merged: field(formData, "merged") === "on",
    })
    return { message: "Saved." }
  })

  revalidateInstructions(id)

  return result
}

/** "Keep mine" on PCP's newer suggested instructions. */
export async function keepInstructionsAction(
  tokenId: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await keepOwnInstructions(ctx, tokenId)
    return {}
  })

  revalidateInstructions(tokenId)

  return result
}

/** "Take PCP's": the newer suggested instructions in place of the token's. */
export async function takeInstructionsAction(
  tokenId: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await takeSuggestedInstructions(ctx, tokenId)
    return {}
  })

  revalidateInstructions(tokenId)

  return result
}

export async function setToolAccessAction(
  tokenId: string,
  serverId: string,
  toolName: string,
  access: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await setToolAccess(
      ctx,
      tokenId,
      serverId,
      toolName,
      parseToolLevel(access, reviewsOn(await readAgentConfig(ctx))),
    )
    return {}
  })

  revalidateTokenPages()

  return result
}

/** "End now" on a tool or site the owner allowed the token for a while. */
export async function endAllowanceAction(
  tokenId: string,
  target:
    | { kind: "tool"; serverId: string; toolName: string; session?: string }
    | { kind: "site"; host: string }
    | { kind: "secret"; secretId: string; origin: string },
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await endAllowance(
      ctx,
      tokenId,
      target?.kind === "site"
        ? { kind: "site", host: String(target.host) }
        : target?.kind === "secret"
          ? {
              kind: "secret",
              secretId: String(target.secretId),
              origin: String(target.origin),
            }
          : {
              kind: "tool",
              serverId: String(target?.serverId),
              toolName: String(target?.toolName),
              ...(target?.session ? { session: String(target.session) } : {}),
            },
    )
    return {}
  })

  revalidateTokenPages()
  revalidatePath("/secrets")

  return result
}

/** The "All tokens" box on a tool's row. */
export async function setToolAccessSharedAction(
  tokenId: string,
  serverId: string,
  toolName: string,
  shared: boolean,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await setToolAccessShared(ctx, tokenId, serverId, toolName, shared === true)
    return {}
  })

  revalidateTokenPages()

  return result
}

export async function setServerToolAccessAction(
  tokenId: string,
  serverId: string,
  access: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await setServerToolAccess(
      ctx,
      tokenId,
      serverId,
      parseToolLevel(access, reviewsOn(await readAgentConfig(ctx))),
    )
    return {}
  })

  revalidateTokenPages()

  return result
}

export async function copyTokenAccessAction(
  tokenId: string,
  sourceTokenId: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await copyTokenAccess(ctx, tokenId, sourceTokenId)
    return {}
  })

  revalidateTokenPages()

  return result
}

/**
 * The client profile a token is answered with: one the owner picks, or
 * "auto" to detect it per request again.
 */
export async function setClientProfileAction(
  tokenId: string,
  profile: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await setTokenClientProfile(
      ctx,
      tokenId,
      profile === "auto" ? null : profile,
    )
    return {}
  })

  revalidateTokenPages()

  return result
}

/**
 * One of the token's own levels for a group of a tool's values (#232);
 * "default" takes it away, so the group follows the level for all tokens,
 * or the tool's own.
 */
export async function setGroupAccessAction(
  tokenId: string,
  groupId: string,
  access: string,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await requireLiveToken(ctx, tokenId)
    await writeGroupLevel(
      ctx,
      tokenId,
      groupId,
      access === "default" ? null : parseToolAccess(access),
    )
    return {}
  })

  revalidateTokenPages()

  return result
}

export async function setGroupAccessSharedAction(
  tokenId: string,
  groupId: string,
  shared: boolean,
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await requireLiveToken(ctx, tokenId)
    await setGroupLevelShared(ctx, tokenId, groupId, shared === true)
    return {}
  })

  revalidateTokenPages()

  return result
}
