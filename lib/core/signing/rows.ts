import type { VaultContext } from "../context"
import { decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { readServerMeta, SERVER_META_SELECT } from "../server-meta"
import { checkSigning, type JwtValues, type SigningConfig } from "./config"

/**
 * Where an endpoint's signing configuration is kept (#228): beside its
 * schema in openapi_spec, sealed under the vault's key with
 * "openapi_spec:<server id>:sealedSigning" as associated data, copied to
 * every instance of the definition as the schema is (endpoints.ts
 * shareSpec). It holds no secret; it is sealed because the rest of the
 * definition is.
 */

function aad(serverId: string): string {
  return `openapi_spec:${serverId}:sealedSigning`
}

/** The column's value for this configuration; null for none. */
export function sealedSigning(
  ctx: VaultContext,
  serverId: string,
  config: SigningConfig | null,
): { sealedSigning: Uint8Array<ArrayBuffer> | null } {
  return {
    sealedSigning: config
      ? (new Uint8Array(
          encryptString(ctx.dek, JSON.stringify(config), aad(serverId)),
        ) as Uint8Array<ArrayBuffer>)
      : null,
  }
}

/** The configuration a row holds, checked again as it is read. */
export function openSigning(
  ctx: VaultContext,
  serverId: string,
  sealed: Uint8Array | null,
): SigningConfig | null {
  if (!sealed) {
    return null
  }

  return checkSigning(
    JSON.parse(decryptString(ctx.dek, Buffer.from(sealed), aad(serverId))),
  )
}

/** An endpoint's signing configuration; null when it has none. */
export async function storedSigning(
  ctx: VaultContext,
  serverId: string,
): Promise<SigningConfig | null> {
  const row = await db().openApiSpec.findFirst({
    where: { serverId, server: { vaultId: ctx.vaultId } },
    select: { sealedSigning: true },
  })

  return openSigning(ctx, serverId, row?.sealedSigning ?? null)
}

/** What a JWT says of this one server: its own, in its sealed values. */
export async function storedJwtValues(
  ctx: VaultContext,
  serverId: string,
): Promise<JwtValues> {
  const row = await db().mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId },
    select: SERVER_META_SELECT,
  })

  return (row && readServerMeta(ctx, row).jwtValues) ?? {}
}
