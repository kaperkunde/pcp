import {
  OWN_SERVER_ID,
  parseBuiltinTools,
  tokenHasOwnTool,
  type OwnToolSwitches,
} from "./program-tools"
import { allowanceHolds, loadToolAllowances } from "./allowances"
import type { ResolvedToken } from "./api-tokens"
import { askerOfClient, type Asker } from "./clients/askers"
import type { DetectedClient } from "./clients/detect"
import type { ToolAccess, ToolTier } from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { readServerNote } from "./personal-notes"
import { byServerName, openServer, type OpenServer } from "./server-meta"
import {
  openTools,
  type OpenTool,
  TOOL_ABOUT_SELECT,
  TOOL_OVERRIDE_SELECT,
  TOOL_SCHEMA_SELECT,
  byToolName,
  TOOL_NAME_SELECT,
} from "./tool-rows"
import { accessOf } from "./constants"
import { accessKey, effectiveLevel, loadToolAccess } from "./tool-access"
import { lazily, tierReader } from "./tool-tiers"
import { withLevels, type GatewayGrouping } from "./tool-groups/decide"
import { groupingKey, loadGroupings, loadGroupLevels } from "./tool-groups/rows"
import { readWrapperOperation } from "./wrappers/definition"
import { featureOn, type Feature } from "./edition"
import { offServers } from "./off-servers"
import { onlyProposes } from "./proposal-tools"
import { storeToolFeature } from "./storage/tools"

/**
 * The servers and tools a token reaches, with its level for each: what the
 * gateway (gateway.ts) serves a request from, and what a wrapper's program
 * calls through (lib/core/wrappers/run.ts).
 */

export type GatewayScope = ResolvedToken & {
  publicUrl: string
  /**
   * The app the request comes from and the profile it is answered with
   * (clients/detect.ts), set by /mcp. Without one (the owner's own pages,
   * tests) nothing is said once per session and nothing is repeated.
   */
  client?: DetectedClient
}

/**
 * A tool as the gateway keeps it for a request: enough to search and list,
 * and the token's level for it. The schema and the call plan are read when a
 * tool is described or called, so a request does not carry every tool's
 * schema, which for a large endpoint is megabytes.
 */
export type GatewayTool = Pick<
  OpenTool,
  "id" | "name" | "title" | "description" | "descriptionOverride"
> & {
  access: ToolAccess
  /**
   * The owner set it to Agent approves (#237): `access` is "ask", and the
   * owner's AI agent may answer a call of it that asks for that reason
   * alone (permission-cover.ts agentCovers). Left out otherwise.
   */
  agent?: true
  /**
   * Its effective tier (lib/core/tool-tiers.ts): which entry tools run it
   * (execute_<tier> and the ones above).
   */
  tier: ToolTier
  /** The owner's tier for it, when they chose one (else its default). */
  tierOverride: ToolTier | null
  /**
   * A wrapper's tool this token sees stands in for this one ("wrapper/tool"):
   * left out of search and list_tools, still called by its name.
   */
  readonly hiddenBy?: string
  /**
   * It needs a feature this PCP does not have (lib/core/edition.ts): left
   * out of search and list_tools, and refused when called.
   */
  notOffered?: Feature
  /**
   * The tool's groups (#232, lib/core/tool-groups/) with this token's level
   * for each: a call's level comes of its argument, so `access` is only the
   * tool's own, which search, visibility and hiding go by.
   */
  grouping?: GatewayGrouping
}

export type GatewayServer = OpenServer & {
  /**
   * Opened the first time it is read (loadGatewayServers): most requests use
   * one server's tools or none, and opening every name takes longer with
   * each tool the owner adds. Read it only where the tools are what is needed.
   */
  readonly tools: GatewayTool[]
  /**
   * The owner's own note on the server (lib/core/personal-notes.ts),
   * opened: what assistants read as "Owner's note" beside its description.
   */
  note?: string | null
}

/** A store's link tools where this PCP offers them (lib/core/edition.ts). */
function offeredStoreTool(tool: { name: string }): boolean {
  const feature = storeToolFeature(tool.name)

  return !feature || featureOn(feature)
}

const STRICTNESS: Record<ToolAccess, number> = {
  allowed: 0,
  ask: 1,
  blocked: 2,
}

/**
 * The servers a token reaches, each tool with the level its calls get: its
 * levels, with "ask" lifted to "allowed" where the owner allowed the tool
 * for a while (lib/core/allowances.ts), for every session or for the one
 * asking (`asker`, else the client's), and that time has not run out, or
 * where the tool only proposes (proposal-tools.ts): its own request is the ask.
 *
 * A wrapper's tool by default never reaches further than the token does: its
 * level is the strictest of its own and of every tool it calls (one the token
 * cannot reach counts as blocked), so a wrapper is blocked wherever one of
 * its calls is, and asks wherever one of them asks. A wrapper the owner
 * approved with its calls ("approved", lib/core/wrappers/definition.ts) has
 * its own level only. Either way a call of one of PCP's own tools
 * (pcp/<tool>) counts as allowed where the token can call that tool itself
 * and as blocked where it cannot, since the call is refused then
 * (program-tools.ts tokenHasOwnTool). The tools a wrapper's tool replaces
 * are hidden from search while that tool is not blocked.
 *
 * Every row is read here, in one go, but a server's tools are opened only
 * when they are read (`tools`), and kept with this request's servers alone:
 * no opened name outlives the request.
 */
export async function loadGatewayServers(
  scope: Pick<GatewayScope, "ctx" | "tokenId" | "serverIds"> &
    Partial<GatewayScope> & { asker?: Asker },
  now = new Date(),
): Promise<GatewayServer[]> {
  const asker = scope.asker ?? askerOfClient(scope.client)
  const [servers, stored, allowances] = await Promise.all([
    db().mcpServer.findMany({
      where: {
        vaultId: scope.ctx.vaultId,
        enabled: true,
        ...(scope.serverIds ? { id: { in: scope.serverIds } } : {}),
      },
      include: {
        tools: {
          select: {
            ...TOOL_ABOUT_SELECT,
            ...TOOL_OVERRIDE_SELECT,
            annotations: true,
          },
        },
      },
    }),
    loadToolAccess(scope.ctx, scope.tokenId),
    loadToolAllowances(scope.ctx, scope.tokenId, now, asker),
  ])

  const off = await offServers(scope.ctx, servers)
  const opened = servers
    .filter((row) => !off.has(row.id))
    .map(({ tools: rows, ...row }) => ({
      server: openServer(scope.ctx, row),
      rows: lazily(() => openTools(scope.ctx, rows).sort(byToolName)),
    }))
    .sort((a, b) => byServerName(a.server, b.server))
  const ids = opened.map(({ server }) => server.id)
  const tierOf = await tierReader(
    scope.ctx,
    ids,
    opened
      .filter(({ server }) => server.kind !== "wrapper")
      .map(({ server, rows }) => ({
        id: server.id,
        kind: server.kind,
        definitionId: server.definitionId,
        tools: lazily(() => new Map(rows().map((tool) => [tool.name, tool]))),
      })),
  )
  const groupings = await loadGroupings(scope.ctx, ids)
  const groupLevels =
    groupings.size > 0 ? await loadGroupLevels(scope.ctx, scope.tokenId) : null
  const loaded: LeveledServer[] = opened.map(({ server, rows }) => ({
    server: { ...server, note: readServerNote(scope.ctx, server) },
    tools: lazily(() =>
      rows()
        .filter((tool) => server.kind !== "storage" || offeredStoreTool(tool))
        .map(({ annotations: _, ...tool }) => {
          const stated = effectiveLevel(stored, server.id, tool.name)
          const level = accessOf(stated)
          const until = allowances.get(accessKey(server.id, tool.name))
          const grouping = groupings.get(groupingKey(server.id, tool.name))
          const { tier, override } = tierOf(server.id, tool.name)

          return {
            ...tool,
            ...(grouping && groupLevels
              ? { grouping: withLevels(grouping, groupLevels) }
              : {}),
            tier,
            tierOverride: override,
            access:
              level === "ask" &&
              (allowanceHolds(until, now.getTime()) ||
                onlyProposes(server.kind, tool.name))
                ? "allowed"
                : level,
            ...(stated === "agent" ? { agent: true as const } : {}),
          }
        }),
    ),
  }))

  return applyWrappers(scope.ctx, loaded, () => ownToolSwitches(scope), off)
}

/** A server with its tools at the token's own levels, before its wrappers. */
type LeveledServer = {
  server: Omit<GatewayServer, "tools">
  tools: () => GatewayTool[]
}

/** The server as the gateway uses it, its tools opened when they are read. */
function gatewayServer(
  server: LeveledServer["server"],
  tools: () => GatewayTool[],
): GatewayServer {
  return {
    ...server,
    get tools() {
      return tools()
    },
  }
}

/** The token's switches for PCP's own tools: the scope's, else its row's. */
async function ownToolSwitches(
  scope: Pick<GatewayScope, "ctx" | "tokenId"> & Partial<GatewayScope>,
): Promise<OwnToolSwitches> {
  if (scope.webFetch !== undefined && scope.builtinTools !== undefined) {
    return { webFetch: scope.webFetch, builtinTools: scope.builtinTools }
  }

  const row = await db().apiToken.findFirst({
    where: { id: scope.tokenId, vaultId: scope.ctx.vaultId },
    select: { webFetch: true, builtinTools: true },
  })

  return {
    webFetch: row?.webFetch ?? false,
    builtinTools: parseBuiltinTools(row?.builtinTools ?? "[]"),
  }
}

/**
 * A wrapper's tools at the strictest level, and what they hide: both worked
 * out when asked, as they open the tools of the servers the wrappers call.
 */
async function applyWrappers(
  ctx: VaultContext,
  servers: LeveledServer[],
  switches: () => Promise<OwnToolSwitches>,
  // A wrapper that calls a server this PCP does not offer (a browser flow,
  // where there is no browser) is left out of search and refused when called.
  off: ReadonlyMap<string, Feature>,
): Promise<GatewayServer[]> {
  const wrappers = servers.filter(({ server }) => server.kind === "wrapper")

  if (wrappers.length === 0) {
    return servers.map(({ server, tools }) => gatewayServer(server, tools))
  }

  const operations = await db().mcpTool.findMany({
    where: { serverId: { in: wrappers.map(({ server }) => server.id) } },
    select: { ...TOOL_SCHEMA_SELECT, ...TOOL_NAME_SELECT },
  })
  const opOf = new Map(
    openTools(ctx, operations).map((row) => [
      accessKey(row.serverId, row.name),
      readWrapperOperation(row.operation),
    ]),
  )
  // Read only where a wrapper calls one of PCP's own tools.
  const own = [...opOf.values()].some((op) =>
    op.calls.some((call) => call.serverId === OWN_SERVER_ID),
  )
    ? await switches()
    : null

  /** Each other server's tools' levels, by name, for the calls wrappers make. */
  const levels = new Map(
    servers
      .filter(({ server }) => server.kind !== "wrapper")
      .map(({ server, tools }) => [
        server.id,
        lazily(
          () =>
            new Map<string, ToolAccess>(
              tools().map((tool) => [tool.name, tool.access]),
            ),
        ),
      ]),
  )
  const operationOf = (serverId: string, tool: string) =>
    opOf.get(accessKey(serverId, tool)) ?? {
      calls: [{ serverId: "", tool: "" }],
      replaces: [],
      callLevels: "token" as const,
    }

  const wrapped = new Map(
    wrappers.map(({ server, tools }) => [
      server.id,
      lazily(() =>
        tools().map((tool): GatewayTool => {
          const op = operationOf(server.id, tool.name)
          let access = tool.access
          // Whether a call it makes asks or is blocked on its own: then the
          // wrapper's call does not ask for its own level alone, and the
          // owner's AI agent does not answer it (#237).
          let innerAsks = false

          for (const call of op.calls) {
            // A wrapper on the owner's approval is held to its own level alone
            // (the calls it lists were approved with it), but for PCP's own
            // tools: those run only where the token can call them itself, the
            // same for both, and their levels are the stores' and providers'
            // the tool calls in turn.
            if (
              op.callLevels === "approved" &&
              call.serverId !== OWN_SERVER_ID
            ) {
              continue
            }

            const inner =
              call.serverId === OWN_SERVER_ID
                ? own && tokenHasOwnTool(own, call.tool)
                  ? "allowed"
                  : "blocked"
                : (levels.get(call.serverId)?.().get(call.tool) ?? "blocked")

            if (inner !== "allowed") {
              innerAsks = true
            }

            if (STRICTNESS[inner] > STRICTNESS[access]) {
              access = inner
            }
          }

          const { agent, ...rest } = tool

          const needs = op.calls
            .map((call) => off.get(call.serverId))
            .find((feature) => feature !== undefined)

          return {
            ...rest,
            ...(needs ? { notOffered: needs } : {}),
            access,
            ...(agent && access === "ask" && !innerAsks ? { agent } : {}),
          }
        }),
      ),
    ]),
  )
  /** What each tool a wrapper's tool stands in for is hidden by. */
  const hidden = lazily(() => {
    const by = new Map<string, string>()

    for (const { server } of wrappers) {
      for (const tool of wrapped.get(server.id)!()) {
        if (tool.access === "blocked") {
          continue
        }

        for (const replaced of operationOf(server.id, tool.name).replaces) {
          const key = accessKey(replaced.serverId, replaced.tool)

          if (!by.has(key)) {
            by.set(key, `${server.slug}/${tool.name}`)
          }
        }
      }
    }

    return by
  })

  return servers.map(({ server, tools }) =>
    gatewayServer(
      server,
      lazily(() =>
        (wrapped.get(server.id) ?? tools)().map((tool) => ({
          ...tool,
          get hiddenBy() {
            return hidden().get(accessKey(server.id, tool.name))
          },
        })),
      ),
    ),
  )
}

/** The tools an assistant with this token may see and call. */
export function visibleTools(server: GatewayServer): GatewayTool[] {
  return server.tools.filter((tool) => tool.access !== "blocked")
}

/**
 * The tools search and list_tools offer: the visible ones, less those
 * a wrapper's tool stands in for.
 */
export function listedTools(server: GatewayServer): GatewayTool[] {
  return visibleTools(server).filter(
    (tool) => !tool.hiddenBy && !tool.notOffered,
  )
}
