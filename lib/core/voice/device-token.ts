import type { ResolvedToken } from "../api-tokens"
import type { VaultContext } from "../context"

/**
 * What a request of the owner's phone runs with: the vault its access token
 * opened, the token, and whether the owner shares the voice keys with it.
 * Made in one place, lib/server/voice-route.ts, for a live token that is a
 * phone's (api_token.voice_device) and no other.
 */
export type VoiceScope = {
  ctx: VaultContext
  vaultId: string
  tokenId: string
  tokenName: string
  /** "Share voice keys with this phone", as it is now. */
  shareKeys: boolean
  /** Until when the access token this request came with works. */
  expiresAt: Date
  publicUrl: string
  /** The token as resolved, for what runs through the gateway as it. */
  token: ResolvedToken
}

/** The scope of a phone's token; null for an assistant's. */
export function voiceScope(
  token: ResolvedToken & { accessExpiresAt: Date },
  publicUrl: string,
): VoiceScope | null {
  if (!token.voiceDevice) {
    return null
  }

  return {
    ctx: token.ctx,
    vaultId: token.ctx.vaultId,
    tokenId: token.tokenId,
    tokenName: token.tokenName,
    shareKeys: token.voiceKeys,
    expiresAt: token.accessExpiresAt,
    publicUrl,
    token,
  }
}
