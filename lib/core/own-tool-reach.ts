import { requireToken } from "./api-tokens"
import { readVisionConfig } from "./capabilities/vision"
import { capabilityProviders } from "./capabilities/candidates"
import { CAPABILITIES } from "./capabilities/list"
import type { VaultContext } from "./context"
import { db } from "./db"
import { loadGatewayServers, type GatewayServer } from "./gateway-servers"
import {
  ownToolSwitch,
  parseBuiltinTools,
  PROGRAM_TOOLS,
  tokenHasOwnTool,
  type ProgramToolGroup,
} from "./program-tools"
import { isStorageKind } from "./servers"

/**
 * PCP's own data tools (program-tools.ts) as a token's page lists them:
 * whether the token can call each, and so whether its programs can, worked
 * out by the gateway's own rules. tokenHasOwnTool is whether the gateway
 * gives the token the tool at all; then a store tool needs a store among
 * the servers it reaches (gateway.ts storeServer), and a capability a
 * provider among their tools (capabilities/candidates.ts), or its call is
 * refused or answers with the owner's link to set one up. The levels of
 * what each calls in turn still decide every call.
 */
export type OwnToolReach = {
  name: string
  label: string
  group: ProgramToolGroup
  canCall: boolean
  /** Why it cannot, or where it works: one short line for the owner. */
  note: string
}

/** What a capability's tool lacks, in the owner's words. */
const NO_PROVIDER: Record<string, string> = {
  read_image: "No image reader among its servers",
  convert_document: "No document converter among its servers",
  describe_image: "No image describer among its servers",
  edit_pdf: "No PDF editor among its servers",
  generate_image: "No image provider among its servers",
}

export async function ownToolReach(
  ctx: VaultContext,
  tokenId: string,
): Promise<OwnToolReach[]> {
  const token = await requireToken(ctx, tokenId)
  const switches = {
    webFetch: token.webFetch,
    builtinTools: parseBuiltinTools(token.builtinTools),
  }
  const servers = await loadGatewayServers({
    ctx,
    tokenId,
    webFetch: switches.webFetch,
    builtinTools: switches.builtinTools,
    serverIds: token.allowAllServers
      ? null
      : (
          await db().apiTokenServer.findMany({
            where: { tokenId },
            select: { serverId: true },
          })
        ).map((link) => link.serverId),
  })
  const stores = servers.filter((server) => isStorageKind(server.kind))
  const providers = new Map<string, string[]>()

  for (const capability of CAPABILITIES) {
    providers.set(
      capability.tool,
      await providerServers(ctx, servers, capability.id),
    )
  }

  const vision = await readVisionConfig(ctx)

  return PROGRAM_TOOLS.map((tool) => {
    const base = { name: tool.name, label: tool.label, group: tool.group }

    if (!tokenHasOwnTool(switches, tool.name)) {
      return {
        ...base,
        canCall: false,
        note: `Turn on ${ownToolSwitch(tool.name) ?? "its switch"}`,
      }
    }

    if (tool.group === "files") {
      return stores.length > 0
        ? {
            ...base,
            canCall: true,
            note: `In ${stores.map((store) => store.name).join(", ")}`,
          }
        : { ...base, canCall: false, note: "No store among its servers" }
    }

    const through = providers.get(tool.name)

    if (tool.name === "describe_image" && vision) {
      return {
        ...base,
        canCall: true,
        note: "With the model on Settings → Image understanding",
      }
    }

    if (through) {
      return through.length > 0
        ? { ...base, canCall: true, note: `Through ${through.join(", ")}` }
        : {
            ...base,
            canCall: false,
            note: NO_PROVIDER[tool.name] ?? "No provider among its servers",
          }
    }

    return {
      ...base,
      canCall: true,
      note:
        tool.name === "web_fetch"
          ? "At its site and method levels"
          : "With the provider on Settings → Web search",
    }
  })
}

/** The servers whose tools provide a capability for this token, by name. */
async function providerServers(
  ctx: VaultContext,
  servers: GatewayServer[],
  id: (typeof CAPABILITIES)[number]["id"],
): Promise<string[]> {
  const found = await capabilityProviders(ctx, servers, id)
  const ids = new Set(
    Object.values(found).flatMap((list) =>
      (list ?? []).map((provider) => provider.tool.serverId),
    ),
  )

  return servers
    .filter((server) => ids.has(server.id))
    .map((server) => server.name)
}
