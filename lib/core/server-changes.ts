import { createHash } from "node:crypto"

import type { VaultContext } from "./context"
import { db } from "./db"
import {
  hasDefinition,
  shareDescription,
  siblingInstances,
} from "./definition-rows"
import { readEmbeddingsConfig } from "./embeddings/config"
import { invalid, isPcpError, PcpError } from "./errors"
import { hiddenCharacter } from "./memories"
import { OWN_SERVER_ID } from "./program-tools"
import { type OpenServer, serverSlugTaken, writeServer } from "./server-meta"
import {
  asServerKind,
  deleteServer,
  getServer,
  kindNoun,
  normalizeNameAndDescription,
  renameServerSlug,
  type ServerKind,
  alertClearable,
  clearAlerts,
  setServerEnabled,
  setToolDescription,
  slugify,
} from "./servers"
import { checkReason } from "./sign-in-changes"
import { openWrapperSpec, WRAPPER_SPEC_SELECT } from "./spec-rows"
import { readVoiceProviders } from "./voice/config"
import { readDefinition } from "./wrappers/definition"

/**
 * An assistant's proposal of what the owner does on a server's page beside
 * its sign-in: its name, short name, description and tools' descriptions,
 * the On switch, read-only for a mail or calendar account or a storage
 * folder, disconnecting its OAuth sign-in and clearing its alert
 * (change_server), and taking it out of PCP (remove_server), as a
 * `server_change` request. It always asks, whatever the token's levels,
 * shows each value now and after, and is made through the owner's own
 * functions, only while the server is as it was when asked (`basis`).
 *
 * Never the address, the credential (change_sign_in proposes that one),
 * public-only or a level: those are proposed by their own tools
 * or are the owner's alone. A kind whose own tool or page holds more of it
 * (an endpoint's words, a wrapper, a service's container, an SSH server's
 * key and what runs on it) is refused before the owner is asked, naming
 * where it is changed.
 */

/** Tool descriptions in one request: the owner reads each one. */
export const MAX_SERVER_TOOL_DESCRIPTIONS = 20
/** As the owner's own save cuts them (servers.ts); here refused, not cut. */
const MAX_DESCRIPTION_CHARS = 1000
const MAX_TOOL_DESCRIPTION_CHARS = 2000
/** Names in a list the owner is shown. */
const MAX_LISTED = 20

/** Kinds whose name, description and tools' descriptions are proposed here. */
const WORDED: ReadonlySet<ServerKind> = new Set([
  "mcp",
  "jmap",
  "imap",
  "caldav",
  "ssh",
  "storage",
] as const)

/** Kinds whose page has no short name to change. */
const FIXED_SLUG: ReadonlySet<ServerKind> = new Set([
  "browser",
  "device",
  "voice",
  "support",
  "log",
] as const)

/** Kinds taken out here: nothing of theirs is left running or locked. */
const REMOVABLE: ReadonlySet<ServerKind> = new Set([
  "mcp",
  "openapi",
  "jmap",
  "imap",
  "caldav",
] as const)

/** Kinds with a read-only switch proposed here. */
const READ_ONLY: ReadonlySet<ServerKind> = new Set([
  "jmap",
  "imap",
  "caldav",
  "storage",
] as const)

/** change_server's arguments. */
export type ServerChangeArgs = {
  server: string
  name?: string
  short_name?: string
  description?: string
  tool_descriptions?: Record<string, string | null>
  enabled?: boolean
  read_only?: boolean
  disconnect?: true
  clear_alert?: true
  reason: string
}

export type ServerChangeAsk = {
  action: "change" | "remove"
  serverId: string
  serverName: string
  /** The server when the owner was asked: a change since then refuses. */
  basis: string
  name?: string
  slug?: string
  description?: string
  /** Tool -> its description in the owner's words, null for the server's own. */
  toolDescriptions?: Record<string, string | null>
  enabled?: boolean
  readOnly?: boolean
  /** Forgets the tokens of its OAuth sign-in. */
  disconnect?: true
  /** Takes away the alert it shows. */
  clearAlert?: true
  /** What the owner is shown, worked out when it was asked. */
  shown: { title: string; lines: string[]; warning: string | null }
}

type LoadedServer = Awaited<ReturnType<typeof getServer>>

/**
 * A key for the server as the owner is shown it: its words, where it is and
 * how it signs in, whether it is on, and every tool with its schema and
 * description, so nothing the yes covers can move behind the request. Its
 * sign-in's date and its alert, which move by themselves, only where the
 * change is about them.
 */
function serverBasis(
  server: LoadedServer,
  change: Pick<ServerChangeAsk, "disconnect" | "clearAlert"> = {},
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        server.name,
        server.slug,
        server.description,
        server.url,
        server.enabled,
        server.readOnly,
        server.publicOnly,
        server.authType,
        server.authSecretId,
        server.definitionId,
        server.tools.map((tool) => [
          tool.name,
          tool.description,
          tool.descriptionOverride,
          tool.inputSchema,
          tool.operation,
        ]),
        ...(change.disconnect
          ? [["sign-in", server.oauthTokensId, server.oauthConnectedAt]]
          : []),
        ...(change.clearAlert
          ? [["alert", server.status, server.statusMessage]]
          : []),
      ]),
    )
    .digest("base64url")
    .slice(0, 22)
}

function listed(names: string[]): string {
  const more = names.length - MAX_LISTED

  return `${names.slice(0, MAX_LISTED).join(", ")}${more > 0 ? `, and ${more} more` : ""}`
}

/** "Orq (orq), an API endpoint at https://…": what the request is about. */
function serverLine(server: LoadedServer): string {
  return `${server.name} (${server.slug}), ${kindNoun(server.kind)}${
    /^[a-z]+:\/\//.test(server.url) ? ` at ${server.url}` : ""
  }`
}

function checkWords(value: string, what: string, max: number): void {
  const hidden = hiddenCharacter(value)

  if (hidden) {
    throw invalid(
      `The ${what} holds a character that does not show on screen (${hidden}). Take it out.`,
    )
  }

  if ([...value].length > max) {
    throw invalid(`Keep the ${what} to ${max} characters.`)
  }
}

/** Why this server's name, description or tools' descriptions are not proposed here. */
function wordsRefusal(server: OpenServer): string | null {
  const kind = asServerKind(server.kind)

  if (server.authType === "google") {
    return `${server.name} comes from the owner's Google sign-in, which they manage on PCP's Google page. Here only enabled can be proposed.`
  }

  if (kind === "openapi") {
    return `${server.name} is an API endpoint: change its name, description or tool descriptions with update_endpoint.`
  }

  if (kind === "wrapper") {
    return `${server.name} is a wrapper: change its name, description or tools with update_wrapper.`
  }

  return WORDED.has(kind)
    ? null
    : `${server.name} is ${kindNoun(kind)}: the owner changes its name and description on its page in PCP.`
}

/** Why read-only is not proposed here for this server. */
async function readOnlyRefusal(server: LoadedServer): Promise<string | null> {
  const kind = asServerKind(server.kind)

  if (kind === "openapi") {
    return `${server.name} is an API endpoint: update_endpoint is about its read-only.`
  }

  if (
    kind === "storage" &&
    (await db().storageRoot.count({
      where: { serverId: server.id, backend: "local" },
    })) > 0
  ) {
    return `${server.name} is PCP's own store, which has no read-only setting.`
  }

  return READ_ONLY.has(kind)
    ? null
    : `${server.name} is ${kindNoun(kind)}, which has no read-only setting: only mail and calendar accounts, storage folders and API endpoints do.`
}

/** The wrappers whose tools call this server's. */
async function wrappersCalling(
  ctx: VaultContext,
  serverId: string,
): Promise<string[]> {
  const rows = await db().wrapperSpec.findMany({
    where: { server: { vaultId: ctx.vaultId } },
    select: WRAPPER_SPEC_SELECT,
  })
  const ids = rows.flatMap((row) => {
    try {
      const { tools } = readDefinition(openWrapperSpec(ctx, row).definition)

      return tools.some((tool) =>
        tool.calls.some((call) => call.serverId === serverId),
      )
        ? [row.serverId]
        : []
    } catch {
      return []
    }
  })

  return Promise.all(
    ids.map(async (id) => (await getServer(ctx, id)).slug),
  ).then((slugs) => slugs.sort())
}

/** Refusals as words for the assistant; anything else is thrown on. */
async function prepared(
  make: () => Promise<ServerChangeAsk | null>,
): Promise<{ ask: ServerChangeAsk } | { refused: string } | null> {
  try {
    const ask = await make()
    return ask && { ask }
  } catch (error) {
    if (isPcpError(error)) {
      return { refused: error.message }
    }

    throw error
  }
}

/**
 * The request for change_server, or why not in words: refused before the
 * owner is asked, nothing written. Null when it would change nothing.
 */
export function prepareServerChange(
  ctx: VaultContext,
  serverId: string,
  args: ServerChangeArgs,
) {
  return prepared(async () => {
    const server = await getServer(ctx, serverId)
    const reason = checkReason(args.reason)
    const words =
      args.name !== undefined ||
      args.description !== undefined ||
      args.tool_descriptions !== undefined

    if (
      !words &&
      args.short_name === undefined &&
      args.enabled === undefined &&
      args.read_only === undefined &&
      !args.disconnect &&
      !args.clear_alert
    ) {
      throw invalid(
        "Nothing to change. Pass at least one of name, short_name, description, tool_descriptions, enabled, read_only, disconnect or clear_alert.",
      )
    }

    const refusal = words ? wordsRefusal(server) : null

    if (refusal) {
      throw invalid(refusal)
    }

    const change: Pick<
      ServerChangeAsk,
      | "name"
      | "slug"
      | "description"
      | "toolDescriptions"
      | "enabled"
      | "readOnly"
      | "disconnect"
      | "clearAlert"
    > = {}
    const lines: string[] = []
    const warnings: string[] = []

    if (args.name !== undefined || args.description !== undefined) {
      checkWords(args.name ?? "", "name", 80)
      checkWords(
        (args.description ?? "").trim(),
        "description",
        MAX_DESCRIPTION_CHARS,
      )
      const next = normalizeNameAndDescription({
        name: args.name ?? server.name,
        description: args.description ?? server.description,
      })

      if (args.name !== undefined && next.name !== server.name) {
        change.name = next.name
        lines.push(`Name: ${server.name} → ${next.name}`)
      }

      if (
        args.description !== undefined &&
        next.description !== server.description
      ) {
        change.description = next.description
        lines.push(
          `Description now:\n${server.description || "(none)"}`,
          `Description after:\n${next.description || "(none)"}`,
        )
      }
    }

    const slug = args.short_name?.trim()

    if (slug !== undefined && slug !== server.slug) {
      await checkSlug(ctx, server, slug)
      change.slug = slug
      lines.push(
        `Short name: ${server.slug} → ${slug}. Assistants name its tools ${slug}/… from then on; a skill, memory or program that says ${server.slug}/… keeps the old name until it is changed`,
      )
    }

    const edits = Object.entries(args.tool_descriptions ?? {})

    if (edits.length > MAX_SERVER_TOOL_DESCRIPTIONS) {
      throw invalid(
        `Ask for at most ${MAX_SERVER_TOOL_DESCRIPTIONS} tool descriptions at a time; the owner reads each one.`,
      )
    }

    const tools = new Map(server.tools.map((tool) => [tool.name, tool]))
    const descriptions: Array<[string, string | null]> = []

    for (const [name, text] of edits) {
      const tool = tools.get(name)

      if (!tool) {
        throw invalid(
          `${server.slug} has no tool called ${name}. list_tools lists them.`,
        )
      }

      const after = text?.trim() || null
      checkWords(
        after ?? "",
        `description of ${name}`,
        MAX_TOOL_DESCRIPTION_CHARS,
      )

      if (after !== (tool.descriptionOverride ?? null)) {
        descriptions.push([name, after])
        lines.push(
          `Description of ${name} now:\n${tool.descriptionOverride ?? tool.description ?? "(none)"}`,
          after === null
            ? `Description of ${name} after: back to the server's own`
            : `Description of ${name} after:\n${after}`,
        )
      }
    }

    if (descriptions.length > 0) {
      change.toolDescriptions = Object.fromEntries(descriptions)
    }

    // The words are its definition's: say which other servers show them.
    if (change.description !== undefined || change.toolDescriptions) {
      const others = hasDefinition(server.kind)
        ? await siblingInstances(ctx, server.id)
        : []

      if (others.length > 0) {
        lines.push(
          `Shared: the descriptions change on ${listed(others.map((other) => other.slug))} too, which ${others.length === 1 ? "has" : "have"} the same definition`,
        )
      }
    }

    if (args.enabled !== undefined && args.enabled !== server.enabled) {
      change.enabled = args.enabled

      if (args.enabled) {
        const names = server.tools.map((tool) => tool.name).sort()

        lines.push(
          `Turns it on: assistants that reach it can use its tools again, at the levels they have (${names.length}${names.length > 0 ? `: ${listed(names)}` : ""})`,
        )
      } else {
        lines.push(
          "Turns it off: its tools are hidden from every assistant until it is turned on again; its settings and levels stay",
        )
        const callers = await wrappersCalling(ctx, server.id)

        if (callers.length > 0) {
          warnings.push(
            `These wrappers call its tools and fail there while it is off: ${listed(callers)}.`,
          )
        }
      }
    }

    if (args.read_only !== undefined) {
      const refused = await readOnlyRefusal(server)

      if (refused) {
        throw invalid(refused)
      }

      if (args.read_only !== server.readOnly) {
        change.readOnly = args.read_only
        lines.push(
          args.read_only
            ? "Read-only: off → on. Its tools that change things are taken away from every assistant, and refused if called; their levels stay for when it is turned off"
            : "Read-only: on → off. Its tools that change things come back for every assistant that reaches it, at the levels they had, or asking you first where none was set",
        )
      }
    }

    if (args.disconnect) {
      if (server.authType !== "oauth") {
        throw invalid(
          server.authType === "google"
            ? `${server.name} signs in through the owner's Google account, which they disconnect on PCP's Google page.`
            : `${server.name} does not sign in with OAuth, so there is nothing to disconnect. change_sign_in proposes another sign-in.`,
        )
      }

      if (server.oauthTokensId) {
        change.disconnect = true
        lines.push(
          "Disconnects its OAuth sign-in: PCP deletes the tokens it holds for it. The service itself may still list PCP as connected until you remove it there",
        )
        const callers = await wrappersCalling(ctx, server.id)
        warnings.push(
          `Its tools stop working until you connect it again on its page.${callers.length > 0 ? ` These wrappers call them: ${listed(callers)}.` : ""}`,
        )
      }
    }

    if (args.clear_alert && server.statusMessage) {
      if (!alertClearable(server)) {
        throw invalid(
          `${server.name}'s alert goes once the owner does what it asks on its page: clearing it would not help.`,
        )
      }

      change.clearAlert = true
      lines.push(
        `Clears its alert, which comes back if it goes wrong again: ${server.statusMessage}`,
      )
    }

    if (Object.keys(change).length === 0) {
      return null
    }

    return {
      action: "change",
      serverId: server.id,
      serverName: server.name,
      basis: serverBasis(server, change),
      ...change,
      shown: {
        title:
          Object.keys(change).length === 1 && change.enabled !== undefined
            ? `Turn ${server.name} ${change.enabled ? "on" : "off"}?`
            : `Change ${server.name}?`,
        lines: [
          serverLine(server),
          ...lines,
          `Why, in the assistant's words: ${reason}`,
          `Nothing else changes: its address,${change.disconnect ? "" : " sign-in,"} tools' levels and tiers and your note stay as they are`,
        ],
        warning: warnings.join(" ") || null,
      },
    } satisfies ServerChangeAsk
  })
}

/** What renameServerSlug refuses, refused before the owner is asked. */
async function checkSlug(
  ctx: VaultContext,
  server: LoadedServer,
  slug: string,
): Promise<void> {
  if (
    FIXED_SLUG.has(asServerKind(server.kind)) ||
    server.authType === "google"
  ) {
    throw invalid(`${server.name}'s short name is PCP's own and stays.`)
  }

  if (!slug || slugify(slug) !== slug) {
    throw invalid(
      "Use lowercase letters, digits and dashes for the short name.",
    )
  }

  if (slug === OWN_SERVER_ID) {
    throw invalid("pcp is the short name of PCP's own tools. Pick another one.")
  }

  if (await serverSlugTaken(ctx, slug, server.id)) {
    throw invalid(`Another server is already called ${slug}.`)
  }
}

/** Why remove_server does not take this one out, or null. */
async function removalRefusal(server: LoadedServer): Promise<string | null> {
  const kind = asServerKind(server.kind)

  if (kind === "wrapper") {
    return `${server.name} is a wrapper: propose deleting it with delete_wrapper.`
  }

  if (server.authType === "google") {
    return `${server.name} comes from the owner's Google sign-in: they remove it on PCP's Google page.`
  }

  if (!REMOVABLE.has(kind)) {
    return `${server.name} is ${kindNoun(kind)}: the owner removes it on its page in PCP, which says what goes with it. change_server can propose turning it off.`
  }

  const service = await db().serviceSpec.findFirst({
    where: { registeredId: server.id },
    select: { serverId: true },
  })

  return service
    ? `${server.name} was registered by a service, and goes when the owner removes that service on its page. change_server can propose turning it off.`
    : null
}

/** The request for remove_server, or why not in words. */
export function prepareServerRemoval(
  ctx: VaultContext,
  serverId: string,
  args: { reason: string },
) {
  return prepared(async () => {
    const server = await getServer(ctx, serverId)
    const refusal = await removalRefusal(server)

    if (refusal) {
      throw invalid(refusal)
    }

    const reason = checkReason(args.reason)
    const [callers, embeddings, voices] = await Promise.all([
      wrappersCalling(ctx, server.id),
      readEmbeddingsConfig(ctx),
      readVoiceProviders(ctx),
    ])
    const uses = [
      ...(callers.length > 0 ? [`the wrappers ${listed(callers)}`] : []),
      ...(embeddings?.provider === "endpoint" &&
      embeddings.serverId === server.id
        ? ["search's embeddings (Settings → Search)"]
        : []),
      ...(voices.some((voice) => voice.endpointId === server.id)
        ? ["PCP Voice (Settings → Voice)"]
        : []),
    ]

    return {
      action: "remove",
      serverId: server.id,
      serverName: server.name,
      basis: serverBasis(server),
      shown: {
        title: `Remove ${server.name} from PCP?`,
        lines: [
          serverLine(server),
          `Goes with it: its ${server.tools.length} tool${server.tools.length === 1 ? "" : "s"} with their levels, tiers and groups, its limits, your note${server.oauthTokensId ? ", and the OAuth tokens PCP holds for it" : ""}. Requests about it that still wait go too`,
          "Stays: the secrets you added, and everything at the server itself",
          `Why, in the assistant's words: ${reason}`,
        ],
        warning: `This cannot be undone; turning it off keeps it.${
          uses.length > 0
            ? ` Still in use, and it stops working there: ${uses.join("; ")}.`
            : ""
        }`,
      },
    } satisfies ServerChangeAsk
  })
}

/** What the owner reads on the request's page. */
export async function describeServerChangeAsk(
  ctx: VaultContext,
  ask: ServerChangeAsk,
  pending: boolean,
): Promise<ServerChangeAsk["shown"]> {
  if (!pending) {
    return ask.shown
  }

  const server = await getServer(ctx, ask.serverId).catch(() => null)

  return server && serverBasis(server, ask) === ask.basis
    ? ask.shown
    : {
        ...ask.shown,
        warning: `${ask.serverName} changed since the assistant asked, so this would change nothing: answer Not now, and the assistant can ask again.`,
      }
}

/**
 * The owner's yes: exactly what they were shown, to the server as it was
 * then, through the functions their own page uses.
 */
export async function applyServerChange(
  ctx: VaultContext,
  ask: ServerChangeAsk,
  {
    syncTools,
    disconnect,
  }: {
    /** Forgets its OAuth sign-in, as Disconnect on its page does. */
    disconnect: (serverId: string) => Promise<void>
    /** Reads a server's tools again once it is on (SyncResult's message). */
    syncTools: (server: OpenServer) => Promise<string>
  },
): Promise<string> {
  const server = await getServer(ctx, ask.serverId).catch(() => null)

  if (!server) {
    throw new PcpError(
      "state",
      `${ask.serverName} is gone, so nothing changed.`,
    )
  }

  if (serverBasis(server, ask) !== ask.basis) {
    throw new PcpError(
      "state",
      `${server.name} changed since this was asked, so nothing changed. Ask again if it is still wanted.`,
    )
  }

  if (ask.action === "remove") {
    const refusal = await removalRefusal(server)

    if (refusal) {
      throw new PcpError("state", refusal)
    }

    await deleteServer(ctx, server.id)
    return `${server.name} (${server.slug}) was removed from PCP. The owner's secrets stay.`
  }

  const done: string[] = []

  // First, since it is the one that can still be refused (a name taken).
  if (ask.slug !== undefined) {
    await renameServerSlug(ctx, server.id, ask.slug)
    done.push(`its short name is ${ask.slug} now (was ${server.slug})`)
  }

  if (ask.name !== undefined || ask.description !== undefined) {
    await writeServer(ctx, server.id, {
      ...(ask.name !== undefined ? { name: ask.name } : {}),
      ...(ask.description !== undefined
        ? { description: ask.description }
        : {}),
    })

    if (ask.name !== undefined) {
      done.push(`its name is ${ask.name} now`)
    }

    if (ask.description !== undefined) {
      await shareDescription(ctx, server.id)
      done.push("its description was changed")
    }
  }

  const descriptions = Object.entries(ask.toolDescriptions ?? {})

  for (const [tool, text] of descriptions) {
    await setToolDescription(ctx, server.id, tool, text)
  }

  if (descriptions.length > 0) {
    done.push(
      `the description of ${descriptions.map(([tool]) => tool).join(", ")} was changed`,
    )
  }

  let read = ""

  // Before its tools are read again, which may find something wrong anew.
  if (ask.clearAlert) {
    await clearAlerts(ctx, [server.id])
    done.push("its alert was cleared")
  }

  if (ask.readOnly !== undefined) {
    await writeServer(ctx, server.id, { readOnly: ask.readOnly })
    done.push(ask.readOnly ? "it is read-only" : "it is no longer read-only")
  }

  if (ask.enabled !== undefined) {
    await setServerEnabled(ctx, server.id, ask.enabled)
    done.push(ask.enabled ? "it is on" : "it is off")
  }

  // It may have changed while it was off, as the owner's switch reads it;
  // and which tools it has goes by read-only.
  if (ask.enabled || ask.readOnly !== undefined) {
    read = await syncTools(await getServer(ctx, server.id))
  }

  if (ask.disconnect) {
    await disconnect(server.id)
    done.push("its sign-in was disconnected")
  }

  return `Changed ${server.name}: ${done.join("; ")}.${read ? ` ${read}` : ""}`
}
