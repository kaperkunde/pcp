import type { PermissionKind, ToolTier } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { visible } from "../permission-rules"
import type { PermissionAsk, PermissionView } from "../permissions"
import { openServer, SERVER_META_SELECT } from "../server-meta"
import { isCalendarKind, isMailKind } from "../servers"
import {
  isServiceAccess,
  isServicePublic,
  isServiceSettings,
} from "../services/changes"
import { isServiceAuto } from "../services/auto-updates"
import { isServiceUpdate } from "../services/updates"
import { highestTier, toolTier } from "../tool-tiers"
import { MAX_APPROVAL_NAME_CHARS } from "./limits"

/**
 * What a permission request asks, as facts the phone words in the call's
 * own language (contract 5.1, the `approval` event's `details`). PCP makes
 * them from the request itself: names of servers and tools the vault holds,
 * and words from the closed lists here. Never a name, reason or description
 * the assistant gave (a new server's name is one: only that one is added is
 * said), never an argument's value, a site, a secret's name, or what only
 * the owner reads on the page (that a group or a folder asks). What PCP does
 * not know is null, and the phone then says the label.
 */
export type ApprovalDetails = {
  kind: PermissionKind
  /** What is done with it; `use` for a call, a page, a site, a script. */
  action: "use" | "create" | "change" | "delete" | "share"
  /** The server it is about, by the name the owner knows it by. */
  server: string | null
  /** That server's kind, or the kind of the one to add. */
  server_kind: string | null
  /** The one tool it is about, on that server. */
  tool: string | null
  /** How far it goes: the tier of the call, or the highest of a run's. */
  access: ToolTier | null
  /** How many tool calls a yes covers at most. */
  calls: number | null
  /**
   * How many things it is about: the emails or reminders a call names, or
   * the levels, settings or places of a secret a proposal changes.
   */
  items: number | null
}

type Facts = Omit<ApprovalDetails, "kind">

const NOTHING: Facts = {
  action: "change",
  server: null,
  server_kind: null,
  tool: null,
  access: null,
  calls: null,
  items: null,
}

/** The details of a request just asked; null when they cannot be made. */
export async function approvalDetails(
  ctx: VaultContext,
  ask: PermissionAsk,
  view: Pick<PermissionView, "serverId" | "serverName" | "serverKind" | "tool">,
): Promise<ApprovalDetails | null> {
  try {
    const facts = { ...NOTHING, ...(await factsOf(ctx, ask, view)) }

    return {
      kind: ask.kind,
      ...facts,
      server: shownName(facts.server),
      tool: shownName(facts.tool),
    }
  } catch (error) {
    // The label and the link still reach the phone.
    console.error("[voice] a request's details failed", {
      kind: ask.kind,
      error: error instanceof Error ? error.name : "unknown",
    })
    return null
  }
}

async function factsOf(
  ctx: VaultContext,
  ask: PermissionAsk,
  view: Pick<PermissionView, "serverId" | "serverName" | "serverKind" | "tool">,
): Promise<Partial<Facts>> {
  const server = { server: view.serverName, server_kind: view.serverKind }

  switch (ask.kind) {
    case "call":
      return {
        ...server,
        action: "use",
        tool: view.tool,
        access: view.serverId
          ? await toolTier(ctx, view.serverId, view.tool)
          : null,
        // A wrapper's program makes calls of its own, as many as it works out.
        calls: view.serverKind === "wrapper" ? null : 1,
        items: itemsNamed(view.serverKind, ask.args),
      }
    case "run": {
      const { asked } = ask.input
      const [first] = asked
      const oneServer =
        first && asked.every((entry) => entry.serverId === first.serverId)
      const oneTool =
        oneServer && asked.every((entry) => entry.tool === first.tool)

      return {
        action: "use",
        server: oneServer ? first.serverName : null,
        tool: oneTool ? first.tool : null,
        access: highestTier(asked.map((entry) => entry.tier)),
        calls: asked.reduce((sum, entry) => sum + entry.times, 0),
      }
    }
    case "fetch":
      return { action: "use", access: methodAccess(ask.input.method) }
    case "exit_use":
      return {
        action: "use",
        access: ask.input.fetch ? methodAccess(ask.input.fetch.method) : null,
      }
    case "script_use":
      return { ...server, action: "use", access: "destructive" }
    case "browse":
    case "browser_handover":
    case "secret_use":
      return { ...server, action: "use" }
    case "tab_pace":
    case "endpoint_change":
    case "limits_change":
    case "sign_in_change":
      return server
    case "server_change": {
      const { action, serverId } = ask.input

      return {
        action: action === "remove" ? "delete" : "change",
        // A removal's request names no server on its row (permissions.ts).
        server: await serverNameNow(ctx, serverId),
        server_kind: view.serverKind,
      }
    }
    case "tool_groups_change":
      return { ...server, tool: ask.input.tool }
    case "note_change":
      return {
        ...(ask.input.target === "server" ? server : {}),
        action: ask.input.note === null ? "delete" : "change",
      }
    case "service_change":
      return isServiceUpdate(ask.input) ||
        isServiceSettings(ask.input) ||
        isServiceAccess(ask.input) ||
        isServicePublic(ask.input) ||
        isServiceAuto(ask.input)
        ? server
        : { action: "create", server_kind: "service" }
    case "register": {
      const { mail, calendar, endpoint } = ask.input

      return {
        action: "create",
        server_kind:
          mail?.protocol ??
          (calendar ? "caldav" : endpoint ? "openapi" : "mcp"),
      }
    }
    case "wrapper_change": {
      const { action, serverId } = ask.input

      return {
        action: action === "create" || action === "delete" ? action : "change",
        // Its name now: the request may carry a new one.
        server: serverId ? await serverNameNow(ctx, serverId) : null,
        server_kind: "wrapper",
      }
    }
    case "memory_share":
      return { action: "share" }
    case "memory_change":
      return { action: ask.input.after === null ? "delete" : "change" }
    case "skill_change": {
      const { before, after, share } = ask.input

      return {
        action: share
          ? "share"
          : after === null
            ? "delete"
            : before === null
              ? "create"
              : "change",
      }
    }
    case "repo_share":
      return { action: "share" }
    case "repo_link":
      return {
        action:
          ask.input.action === "link"
            ? "create"
            : ask.input.action === "unlink"
              ? "delete"
              : "change",
      }
    case "secret_request":
      return { action: "create" }
    case "secret_sites_change":
      return { items: ask.input.add.length + ask.input.remove.length }
    case "secret_change": {
      const { action, scope } = ask.input

      return {
        action: action === "delete" ? "delete" : "change",
        items: scope
          ? scope.addSites.length +
            scope.removeSites.length +
            scope.addServers.length +
            scope.removeServers.length
          : null,
      }
    }
    case "access": {
      const { levels, tiers = [], rules = [] } = ask.input

      return { items: levels.length + tiers.length + rules.length }
    }
    case "settings_change":
      return { items: ask.input.changes.length }
    case "token_group_change":
      return {
        action: ask.input.base ? "create" : "change",
        items: ask.input.effects.length,
      }
    case "token_change":
      return { action: ask.input.action === "revoke" ? "delete" : "change" }
    case "met_sites_clear":
      return { action: "delete" }
    case "repo_change":
    case "knock_trust":
    case "pcp_update":
      return {}
  }
}

/**
 * The emails, events or reminders a call names by id. Only for the tools PCP
 * wrote, where `id` and `ids` are known to mean that; how many, never which.
 */
function itemsNamed(
  serverKind: string | null,
  args: Record<string, unknown>,
): number | null {
  if (!serverKind || !(isMailKind(serverKind) || isCalendarKind(serverKind))) {
    return null
  }

  if (Array.isArray(args.ids)) {
    return new Set(args.ids).size
  }

  return typeof args.id === "string" ? 1 : null
}

/** A web request's access by its method, as an API endpoint's tools have it. */
function methodAccess(method: string): ToolTier | null {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
      return "read"
    case "POST":
    case "PUT":
    case "PATCH":
      return "write"
    case "DELETE":
      return "destructive"
    default:
      return null
  }
}

/** A server's name as the vault has it now. */
export async function serverNameNow(
  ctx: VaultContext,
  serverId: string,
): Promise<string | null> {
  const row = await db().mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId },
    select: SERVER_META_SELECT,
  })

  return row ? openServer(ctx, row).name : null
}

function shownName(name: string | null): string | null {
  return name === null
    ? null
    : visible(name, { oneLine: true }).slice(0, MAX_APPROVAL_NAME_CHARS)
}
