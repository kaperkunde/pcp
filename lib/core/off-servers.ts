import { db } from "./db"
import { featureOn, type Feature } from "./edition"
import type { VaultContext } from "./context"

/**
 * What this PCP lacks (lib/core/edition.ts) that a server needs. A vault
 * restored from another PCP keeps such a server's rows; they are neither
 * offered nor called.
 */
export function offKind(kind: string): Feature | null {
  if (kind === "browser") {
    return featureOn("browser") ? null : "browser"
  }

  if (kind === "ssh") {
    return featureOn("ssh") ? null : "ssh"
  }

  // A service is a container on an SSH server.
  if (kind === "service") {
    return !featureOn("services") ? "services" : offKind("ssh")
  }

  return null
}

/**
 * The same for the rows themselves, which also covers what a kind alone
 * does not say: a storage folder on an SSH server (PCP's own store is in
 * its data folder), and a server a service registered that PCP reaches
 * through the SSH connection.
 */
export async function offServers(
  ctx: VaultContext,
  rows: ReadonlyArray<{ id: string; kind: string }>,
): Promise<Map<string, Feature>> {
  const off = new Map<string, Feature>()

  for (const row of rows) {
    const feature = offKind(row.kind)

    if (feature) {
      off.set(row.id, feature)
    }
  }

  const tunnelled = offKind("service")

  if (tunnelled) {
    const specs = await db().serviceSpec.findMany({
      where: { reach: "tunnel", server: { vaultId: ctx.vaultId } },
      select: { registeredId: true },
    })

    for (const { registeredId } of specs) {
      if (registeredId) {
        off.set(registeredId, tunnelled)
      }
    }
  }

  if (!featureOn("ssh")) {
    const roots = await db().storageRoot.findMany({
      where: { backend: "sftp", server: { vaultId: ctx.vaultId } },
      select: { serverId: true },
    })

    for (const { serverId } of roots) {
      off.set(serverId, "ssh")
    }
  }

  return off
}
