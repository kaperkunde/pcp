import "server-only"

import { headers } from "next/headers"

import type { VaultContext } from "@/lib/core/context"
import { hostedEnv, hostSettingsManaged } from "@/lib/core/edition"
import {
  getSetting,
  getVaultSetting,
  SETTING_PUBLIC_URL,
} from "@/lib/core/settings"
import { ownerVault } from "@/lib/core/vault"
import { originFromHeaders } from "@kaperkunde/security"

/**
 * Where PCP is reachable from outside, for OAuth redirect URIs and the
 * endpoint address shown to the owner. Nothing has to be configured: the
 * request's own Host (and a proxy's X-Forwarded-* headers) say where it
 * came in. The owner can pin it in Settings when that guess is wrong. On a
 * PCP pcp.gg hosts (lib/core/edition.ts), pcp.gg's `PCP_PUBLIC_URL` is the
 * address and the owner pins none; without one, the request's.
 */

export { originFromHeaders }

export async function requestOrigin(): Promise<string> {
  return originFromHeaders(await headers())
}

/**
 * The address pcp.gg set for a hosted PCP; undefined where the owner
 * decides (self-hosted), null where pcp.gg set none.
 */
export function managedPublicUrl(): string | null | undefined {
  return hostSettingsManaged() ? (hostedEnv()?.publicUrl ?? null) : undefined
}

export async function publicUrlFor(
  ctx: VaultContext,
  request?: Request,
): Promise<string> {
  const managed = managedPublicUrl()
  const pinned =
    managed === undefined ? await getSetting(ctx, SETTING_PUBLIC_URL) : managed

  if (pinned) {
    return pinned
  }

  return request ? originFromHeaders(request.headers) : requestOrigin()
}

/**
 * The public URL for a request nobody signed in to make (an authorization
 * server fetching PCP's client metadata document): the owner's pinned
 * address, or where the request came in.
 */
export async function publicUrlWithoutSession(
  request: Request,
): Promise<string> {
  const managed = managedPublicUrl()

  if (managed !== undefined) {
    return managed || originFromHeaders(request.headers)
  }

  const vault = await ownerVault()
  const pinned = vault
    ? await getVaultSetting(vault.id, SETTING_PUBLIC_URL)
    : null

  return pinned || originFromHeaders(request.headers)
}
