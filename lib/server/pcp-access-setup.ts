import type { PcpAccessSetup } from "@/components/service-pcp-access"
import type { VaultContext } from "@/lib/core/context"
import { listServers } from "@/lib/core/servers"
import { getVault } from "@/lib/core/vault"

import { publicUrlFor } from "./public-url"

/**
 * What a page needs to offer a service access to PCP
 * (components/service-pcp-access.tsx): the servers its token may reach, the
 * account for the password, and the address assistants connect to.
 */
export async function pcpAccessSetup(
  ctx: VaultContext,
): Promise<PcpAccessSetup> {
  const [servers, vault, publicUrl] = await Promise.all([
    listServers(ctx),
    getVault(ctx.vaultId),
    publicUrlFor(ctx),
  ])

  return {
    servers: servers.map(({ id, name, kind }) => ({ id, name, kind })),
    username: vault.name,
    url: `${publicUrl.replace(/\/+$/, "")}/mcp`,
  }
}
