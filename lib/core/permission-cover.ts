import { toolReviewOn } from "./agent/tool-rules"
import { allowedReach, decideScript, scriptReaches } from "./browser-scripts"
import { secretUseStands } from "./browser-secrets"
import type {
  BrowseAsk,
  ExitUseAsk,
  ScriptUseAsk,
  SecretUseAsk,
} from "./browser/types"
import type { Asker } from "./clients/askers"
import type { VaultContext } from "./context"
import { db } from "./db"
import type { FetchMethodGroup } from "./constants"
import { decideExit, findExitByName } from "./exits/exits"
import type { FetchArgs } from "./fetch/request"
import {
  methodGroup,
  resolveFetchAccess,
  type FetchRuleSet,
} from "./fetch/rules"
import { loadGatewayServers, type GatewayServer } from "./gateway-servers"
import { collectHandleIds } from "./result-handles"
import { decideCallFolders } from "./storage/folder-levels"
import { decideLevel, readValues } from "./tool-groups/decide"
import { scriptRunner, type ScriptRunner } from "./tool-groups/run"
import { needsConnecting } from "./upstream"
import { fetchHostOf, loadFetchRules } from "./web-fetch"

/**
 * Whether the owner's levels, as they stand now, would let a waiting
 * request go through without asking (#211): what an answer that leaves a
 * standing rule ("Always allow", "Allow for") checks every other request
 * of the token against before it settles the ones it covers.
 *
 * Each kind is read by the same functions that decided to ask in the first
 * place (the gateway's levels with allowances, web fetch's and the
 * browser's site lines, an exit's level, scripts at a site and the hosts
 * they reach, a secret's allowance at an origin), never by comparing
 * names. Only these kinds are read; any other stays waiting.
 */

/** The kinds whose standing answer is a level an evaluation can read. */
export const COVERABLE_KINDS = [
  "call",
  "fetch",
  "browse",
  "exit_use",
  "script_use",
  "secret_use",
] as const

export type CoverableKind = (typeof COVERABLE_KINDS)[number]

export function isCoverableKind(kind: string): kind is CoverableKind {
  return (COVERABLE_KINDS as readonly string[]).includes(kind)
}

/** A waiting request as the check reads it: its kind, token, tool and arguments. */
export type CoverableRequest = {
  kind: string
  tokenId: string
  serverId: string | null
  toolName: string
  restoreKept: boolean
  /** The session that asked: what was allowed for it alone covers it too. */
  askedBy?: Asker
  args: unknown
  /**
   * The canonical id the request's call made when it asked because of a
   * group (#232): reused, so no program runs to read it again.
   */
  canonical?: string | null
}

/**
 * The check, for one sweep: what it reads per token (servers and levels,
 * site lines) is read once and kept for the sweep alone, so every request
 * is held to the levels as they stood after the owner's save.
 */
export function coverage(
  ctx: VaultContext,
  {
    publicUrl = "",
    scripts = (tokenId: string) => scriptRunner({ ctx, tokenId, publicUrl }),
  }: {
    publicUrl?: string
    /** Runs a group's programs for a token; replaced in tests. */
    scripts?: (tokenId: string) => ScriptRunner
  } = {},
): (request: CoverableRequest) => Promise<boolean> {
  const servers = new Map<string, Promise<GatewayServer[]>>()
  const sites = new Map<string, Promise<FetchRuleSet>>()

  const serversOf = (tokenId: string, asker: Asker) => {
    const key = `${tokenId}\n${asker ?? ""}`
    let found = servers.get(key)

    if (!found) {
      found = loadServers(ctx, tokenId, asker)
      servers.set(key, found)
    }

    return found
  }

  const rulesOf = (tokenId: string) => {
    let found = sites.get(tokenId)

    if (!found) {
      found = loadFetchRules(ctx, tokenId)
      sites.set(tokenId, found)
    }

    return found
  }

  async function siteAllowed(
    tokenId: string,
    url: string,
    group: FetchMethodGroup,
  ): Promise<boolean> {
    let host: string

    try {
      host = fetchHostOf({ url })
    } catch {
      return false
    }

    return (
      resolveFetchAccess(await rulesOf(tokenId), host, group).access ===
      "allowed"
    )
  }

  async function exitAllowed(tokenId: string, exitId: string) {
    return (await decideExit(ctx.vaultId, tokenId, exitId)).access === "allowed"
  }

  async function exitNamed(tokenId: string, name: string) {
    const exit = await findExitByName(ctx, name)

    return exit !== null && exitAllowed(tokenId, exit.id)
  }

  return async (request) => {
    if (!isCoverableKind(request.kind) || request.restoreKept) {
      return false
    }

    const { tokenId } = request

    switch (request.kind) {
      case "call": {
        const server = (await serversOf(tokenId, request.askedBy ?? null)).find(
          (entry) => entry.id === request.serverId,
        )
        const tool = server?.tools.find(
          (entry) => entry.name === request.toolName,
        )

        if (!server || !tool) {
          return false
        }

        const args = (request.args ?? {}) as Record<string, unknown>

        // The store folders it reaches or hands files on from (#238), as
        // the gateway reads them: a folder that still asks keeps it waiting.
        if (
          (
            await decideCallFolders(
              ctx,
              tokenId,
              { id: server.id, name: server.name, kind: server.kind },
              tool.name,
              args,
            )
          ).access !== "allowed"
        ) {
          return false
        }

        // A tool with groups is read as a call of it would be (#232): the
        // canonical id the request made is reused, else its program runs.
        // Reused only for a call with one value as the grouping reads it
        // now (#246): never for another value, as one a grouping by more
        // arguments since would read beside it.
        const stored = request.canonical ?? null
        const read = tool.grouping
          ? readValues(args, tool.grouping.arguments)
          : null
        const run: ScriptRunner =
          stored !== null && read !== null && new Set(read).size === 1
            ? async (_grouping, which) =>
                which === "canonical" ? stored : null
            : scripts(tokenId)

        return (
          (
            await decideLevel({
              grouping: tool.grouping,
              args,
              base: tool.access,
              run,
            })
          ).access === "allowed"
        )
      }

      case "fetch": {
        const args = request.args as FetchArgs

        return (
          (await siteAllowed(tokenId, args.url, methodGroup(args.method))) &&
          (!args.exit || (await exitNamed(tokenId, args.exit)))
        )
      }

      case "browse": {
        const args = request.args as BrowseAsk

        return (
          (await siteAllowed(tokenId, args.url, "GET")) &&
          (!args.exit || (await exitNamed(tokenId, args.exit)))
        )
      }

      case "exit_use": {
        const args = request.args as ExitUseAsk

        if (!(await exitAllowed(tokenId, args.exitId))) {
          return false
        }

        // With the exit allowed, the site is asked about on its own: the
        // request is covered only where that would not ask either.
        return args.fetch
          ? siteAllowed(tokenId, args.fetch.url, methodGroup(args.fetch.method))
          : args.browse
            ? siteAllowed(tokenId, args.browse.url, "GET")
            : false
      }

      case "script_use": {
        const args = request.args as ScriptUseAsk

        if ((await decideScript(ctx, tokenId, args.site)) !== "allowed") {
          return false
        }

        const kept = await allowedReach(ctx, tokenId, args.site)

        return (args.reach ?? []).every((host) =>
          scriptReaches(args.site, host, kept),
        )
      }

      case "secret_use": {
        const args = request.args as SecretUseAsk

        return secretUseStands(ctx, {
          tokenId,
          name: args.secretName,
          origin: args.origin,
          outOfScope: args.outOfScope === true,
        })
      }
    }
  }
}

/** The servers the token reaches, each tool at its level with allowances. */
async function loadServers(
  ctx: VaultContext,
  tokenId: string,
  asker: Asker = null,
): Promise<GatewayServer[]> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    select: { allowAllServers: true, servers: { select: { serverId: true } } },
  })

  if (!token) {
    return []
  }

  return loadGatewayServers({
    ctx,
    tokenId,
    asker,
    serverIds: token.allowAllServers
      ? null
      : token.servers.map((link) => link.serverId),
  })
}

/**
 * Whether the owner's AI agent may answer this waiting call itself (#237):
 * a call, at Agent approves for its token as the levels stand now, asking
 * for that reason alone. Never one that asks because of a group, nor of a
 * tool with groups at all, nor one put back from kept values, nor one
 * whose arguments hold a kept result (the owner reads a handle's name, not
 * what it holds), nor a call of a server that is off or not connected
 * (the gateway serves enabled servers only), nor a call of a tool the
 * owner turned the agent's reviews off for (#254), so a review under way
 * when they did never approves. Read with the gateway's own reads, as
 * `coverage` reads them.
 */
export async function agentCovers(
  ctx: VaultContext,
  request: CoverableRequest & {
    grouped: boolean
    /** It asked because of store folders (#238): the owner's alone. */
    folder?: boolean
  },
): Promise<boolean> {
  if (
    request.kind !== "call" ||
    request.restoreKept ||
    request.grouped ||
    request.folder === true ||
    !request.serverId ||
    collectHandleIds(request.args ?? {}).length > 0
  ) {
    return false
  }

  const server = (await loadServers(ctx, request.tokenId)).find(
    (entry) => entry.id === request.serverId,
  )
  const tool = server?.tools.find((entry) => entry.name === request.toolName)

  return (
    server !== undefined &&
    !needsConnecting(server) &&
    tool !== undefined &&
    tool.agent === true &&
    tool.access === "ask" &&
    tool.grouping === undefined &&
    (await toolReviewOn(ctx, server.id, tool.name)) &&
    // Nor a call a store folder's level asks about now (#238).
    (
      await decideCallFolders(
        ctx,
        request.tokenId,
        { id: server.id, name: server.name, kind: server.kind },
        tool.name,
        (request.args ?? {}) as Record<string, unknown>,
      )
    ).access === "allowed"
  )
}
