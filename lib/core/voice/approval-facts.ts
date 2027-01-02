import type { ToolTier } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { isBoundOrigin } from "../browser-secrets"
import type { BrowseAsk } from "../browser/types"
import type { FetchArgs } from "../fetch/request"
import { visible } from "../permission-rules"
import { OWN_SERVER_ID, programTool } from "../program-tools"
import type { PermissionAsk, PermissionView } from "../permissions"
import { resolveSecretRef } from "../secret-refs"
import { isServiceUpdate } from "../services/updates"
import {
  isServiceAccess,
  isServicePublic,
  isServiceSettings,
} from "../services/changes"
import type { ServiceFolders } from "../services/folders"
import { isServiceAuto } from "../services/auto-updates"
import { openTool, toolNameWhere } from "../tool-rows"
import { readOwnToolTiers, toolTier } from "../tool-tiers"
import { readWrapperOperation } from "../wrappers/definition"
import { serverNameNow } from "./approval-details"
import {
  MAX_FACT_ITEMS,
  MAX_FACT_VALUE_CHARS,
  MAX_FACTS_CHARS,
  MAX_KEY_FACT_VALUE_CHARS,
} from "./limits"

/**
 * What a permission request does, as a short English text the owner's phone
 * says aloud before the assistant's own reason (`why`), so that nobody can
 * say one thing and have the owner allow another. Every sentence is PCP's,
 * made from the request itself; whatever text the request carries (an
 * argument, a name, a memory) stands in double quotes, which nothing inside
 * them can end. What an assistant wrote about the request (a reason, a note
 * to the owner, a hand-over's message) is never in it, nor what only the
 * owner reads on the page (that a group or a folder asks).
 */
export type ApprovalFacts = {
  text: string
  /** Something was cut short or left out: the page has the rest. */
  more: boolean
}

/**
 * The facts, and whether they say it all in words a listener can judge
 * (`plain`): nothing cut or left for the page, and nothing that only reads
 * as a code (an id, an address made to look like another). Only such a
 * request may be answered by a knock (knock-rules.ts). It is not the
 * phone's: what it says is the facts.
 */
export type SpokenFacts = { facts: ApprovalFacts; plain: boolean }

/** The facts of a request just asked; null when they cannot be made. */
export async function approvalFacts(
  ctx: VaultContext,
  ask: PermissionAsk,
  view: Pick<PermissionView, "serverId" | "serverName" | "tool">,
): Promise<SpokenFacts | null> {
  try {
    const say = new Facts()
    await factsOf(ctx, ask, view, say)
    const facts = say.done()
    return { facts, plain: !facts.more && !say.unclear }
  } catch (error) {
    console.error("[voice] a request's facts failed", {
      kind: ask.kind,
      error: error instanceof Error ? error.name : "unknown",
    })
    return null
  }
}

/**
 * Arguments that say whom, what or how much, by a word of their name: said
 * first, and with more of their value. Only an order: every other argument
 * follows, and what no longer fits sets `more`.
 */
const KEY_WORDS = new Set(
  "to cc bcc recipient recipients email phone address iban account payee amount price total cost currency quantity count id ids name path paths folder file url uri host site title subject query command branch date start end time enabled delete force".split(
    " ",
  ),
)

const PLAIN_NAME = /^[A-Za-z0-9_.$-]{1,40}$/

/** "calendarId", "calendar_id" and "calendar-id" as words. */
const words = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .trim()

/** Words of a name whose value stands for a thing without saying which. */
const ID_WORDS = new Set([
  "id",
  "ids",
  "uid",
  "uids",
  "uuid",
  "guid",
  "ref",
  "refs",
])

/** Words of a name whose value is a place on a screen, whatever is there. */
const PLACE_WORDS = new Set(["coordinate", "coordinates"])

/** The browser's arguments that point at an element or a place, unnamed. */
const UNNAMED_TARGETS = ["ref", "to_ref", "x", "to_x"]

/** The browser's tools that act on whatever has the focus or is open. */
const UNNAMED_ACTS = new Set(["press_key", "handle_dialog"])

/**
 * Whether a value says nothing to someone who only hears it: an id that is
 * a number or a code, or a long run of letters and digits anywhere.
 */
function isCode(value: unknown, isId: boolean): boolean {
  if (Array.isArray(value)) return value.some((each) => isCode(each, isId))
  if (typeof value === "number") return isId
  if (typeof value !== "string") return false

  const parts = value.split(/[^A-Za-z0-9]+/)
  const mixed = (part: string) => /\d/.test(part) && /[A-Za-z]/.test(part)

  return (
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(value) ||
    parts.some((part) => part.length >= 16 && mixed(part)) ||
    (isId &&
      !value.includes("@") &&
      (/\d/.test(value) ||
        parts.some((part) => (part.match(/[a-z][A-Z]/g) ?? []).length > 1)))
  )
}

type Argument = { path: string[]; value: unknown }

/** Builds the text, and notes when it leaves something out. */
class Facts {
  private readonly parts: string[] = []
  private length = 0
  private more = false
  /** Said in full, yet not in words that tell what it is about. */
  unclear = false

  /** What is said does not tell a listener what it is about. */
  vague(): this {
    this.unclear = true
    return this
  }

  /** Something of the request is on the page only. */
  rest(): this {
    this.more = true
    return this
  }

  add(sentence: string): this {
    if (this.length + sentence.length > MAX_FACTS_CHARS && this.length > 0) {
      return this.rest()
    }

    this.parts.push(sentence)
    this.length += sentence.length + 1
    return this
  }

  /** Text of the request, as a quote. */
  quote(text: string, max = MAX_FACT_VALUE_CHARS): string {
    const cut = text.length > max
    // A pair of surrogates is not cut in two, which would be written out.
    const kept = cut ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text

    if (cut) this.more = true

    const flat = kept.replace(/\s+/g, " ").trim()
    const shown = visible(flat, { oneLine: true })

    // Written out as codes: what the page shows, and nobody can follow by ear.
    if (shown !== flat) this.vague()

    return `"${shown.replace(/["\u201C-\u201F\u00AB\u00BB\uFF02]/g, "'")}${cut ? "…" : ""}"`
  }

  /** The host of an address: it is what tells one site from another. */
  site(address: string): string {
    try {
      const { host } = new URL(address)
      // Letters of another script, which may be drawn as another site's.
      if (/(^|\.)xn--/.test(host)) this.vague()
      return host && host.length <= MAX_KEY_FACT_VALUE_CHARS
        ? host
        : this.quote(address, MAX_KEY_FACT_VALUE_CHARS)
    } catch {
      return this.quote(address, MAX_KEY_FACT_VALUE_CHARS)
    }
  }

  /** The first few of a list, and how many follow. */
  list(items: string[], of = items.length): string {
    const shown = items.slice(0, MAX_FACT_ITEMS)
    const left = of - shown.length

    if (left > 0) this.more = true

    return `${shown.join(", ")}${left > 0 ? ` and ${left} more` : ""}`
  }

  private value(value: unknown, max: number): string {
    if (value === null || value === undefined || value === "") return "empty"
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value)
    }
    if (typeof value === "string") return this.quote(value, max)

    if (Array.isArray(value)) {
      return value.length === 0
        ? "empty"
        : this.list(
            value
              .slice(0, MAX_FACT_ITEMS)
              .map((each) => this.value(each, MAX_FACT_VALUE_CHARS)),
            value.length,
          )
    }

    if (isHandle(value)) {
      this.more = true
      return "a file or text PCP keeps"
    }

    const secret = secretNameIn(value)

    return secret === null
      ? this.quote(JSON.stringify(value), max)
      : `your secret ${this.quote(secret)}`
  }

  /**
   * What a call carries, one sentence each, whom and how much first. With
   * `judged`, for a call that changes something, a value that is only a code
   * leaves the listener not knowing what is changed.
   */
  args(args: Record<string, unknown>, judged = false): this {
    const ranked = leaves(args).map((each) => {
      const key = [...each.path].reverse().find((part) => !/^\d+$/.test(part))
      const named = words(key ?? "").split(" ")
      const matters = named.some((word) => KEY_WORDS.has(word))

      if (
        judged &&
        (named.some((word) => PLACE_WORDS.has(word)) ||
          isCode(
            each.value,
            named.some((word) => ID_WORDS.has(word)),
          ))
      ) {
        this.vague()
      }

      const long =
        typeof each.value === "string" &&
        each.value.length > MAX_FACT_VALUE_CHARS

      return { ...each, matters, rank: matters ? 0 : long ? 2 : 1 }
    })

    // Names of arguments can be the assistant's too, where a tool takes any.
    if (ranked.length > 0) this.add("Its values:")

    for (const { path, value, matters } of ranked.sort(
      (a, b) => a.rank - b.rank,
    )) {
      const name = path
        .map((part) => (PLAIN_NAME.test(part) ? words(part) : this.quote(part)))
        .join(" ")
      this.add(
        `${name}: ${this.value(value, matters ? MAX_KEY_FACT_VALUE_CHARS : MAX_FACT_VALUE_CHARS)}.`,
      )
    }

    return this
  }

  done(): ApprovalFacts {
    return { text: this.parts.join(" "), more: this.more }
  }
}

const onlyKeys = (value: unknown, keys: string[]): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(value).every((key) => keys.includes(key))

/** {"$result": "<id>", …}: a kept result. Anything beside it is said itself. */
const isHandle = (value: unknown): boolean =>
  typeof (value as { $result?: unknown } | null)?.$result === "string" &&
  onlyKeys(value, ["$result", "as", "name", "type"])

/** {"$secret": "<name>", …}: the secret PCP fills in there; else null. */
function secretNameIn(value: unknown): string | null {
  const name = (value as { $secret?: unknown } | null)?.$secret
  return typeof name === "string" && onlyKeys(value, ["$secret", "part"])
    ? name
    : null
}

/**
 * The values of a call's arguments, those inside objects each on their own (an
 * API's body), with the names that lead there.
 */
function leaves(value: unknown, path: string[] = []): Argument[] {
  const inside =
    typeof value === "object" &&
    value !== null &&
    path.length < 8 &&
    !isHandle(value) &&
    secretNameIn(value) === null

  if (!inside) return [{ path, value }]

  if (Array.isArray(value)) {
    return value.some((each) => typeof each === "object" && each !== null)
      ? value.flatMap((each, index) => leaves(each, [...path, `${index + 1}`]))
      : [{ path, value }]
  }

  const entries = Object.entries(value).filter(([, each]) => each !== undefined)

  return entries.length === 0 && path.length > 0
    ? [{ path, value: null }]
    : entries.flatMap(([key, each]) => leaves(each, [...path, key]))
}

const TIER_WORDS: Record<ToolTier, string> = {
  read: "which only reads",
  write: "which can change things",
  destructive: "which can delete or change things for good",
}

const toolWords = (say: Facts, tool: string, server: string | null) =>
  `the tool ${say.quote(words(tool))}${server === null ? "" : ` of ${say.quote(server)}`}`

/**
 * What a wrapper's program may call, as PCP's page names it: a yes lets all
 * of it run, what would ask included, so a listener hears each of them.
 */
async function wrapperFacts(
  ctx: VaultContext,
  serverId: string,
  toolName: string,
  say: Facts,
): Promise<void> {
  const row = await db().mcpTool.findFirst({
    where: toolNameWhere(ctx, serverId, toolName),
  })
  const { calls } = readWrapperOperation(
    row ? openTool(ctx, row).operation : null,
  )
  const named: string[] = []

  // No more are looked up than are said; list() notes the rest.
  for (const call of calls.slice(0, MAX_FACT_ITEMS)) {
    const own = call.serverId === OWN_SERVER_ID
    const server = own ? "PCP" : await serverNameNow(ctx, call.serverId)
    const tier = own
      ? ((await readOwnToolTiers(ctx))[call.tool] ??
        programTool(call.tool)?.tier ??
        "destructive")
      : await toolTier(ctx, call.serverId, call.tool)

    if (server === null) say.rest()
    named.push(`${toolWords(say, call.tool, server)}, ${TIER_WORDS[tier]}`)
  }

  if (named.length > 0) {
    say.add(`Its program may call ${say.list(named, calls.length)}.`)
  }
}

/** The folders of its SSH server a service is given; none said when none change. */
function folderFacts(say: Facts, given: ServiceFolders | undefined): void {
  if (!given) return

  if (given.folders.length === 0) {
    say.add("It gets no folder of its SSH server any more.")
    return
  }

  say.add(
    `It gets these folders of its SSH server: ${say.list(
      given.folders.map(
        ({ folder, access }) =>
          `${say.quote(folder, MAX_KEY_FACT_VALUE_CHARS)}, ${access === "write" ? "to read and change" : "to read"}`,
      ),
    )}.`,
  )
}

function fetchFacts(say: Facts, input: FetchArgs): void {
  say
    .add(
      `Send a ${words(input.method).toUpperCase()} request to ${say.site(input.url)}.`,
    )
    .add(`Address: ${say.quote(input.url, MAX_KEY_FACT_VALUE_CHARS)}.`)

  if (input.exit) say.add(`Through the exit ${say.quote(input.exit)}.`)
  if (input.body) say.add(`It sends: ${say.quote(input.body)}.`)
  if (Object.keys(input.headers).length > 0) say.rest()
}

function browseFacts(say: Facts, input: BrowseAsk): void {
  say
    .add(`Open ${say.site(input.url)} in PCP's browser.`)
    .add(`Address: ${say.quote(input.url, MAX_KEY_FACT_VALUE_CHARS)}.`)

  if (input.exit) say.add(`Through the exit ${say.quote(input.exit)}.`)
}

async function factsOf(
  ctx: VaultContext,
  ask: PermissionAsk,
  view: Pick<PermissionView, "serverId" | "serverName" | "tool">,
  say: Facts,
): Promise<void> {
  const nameOf = async (serverId: string | null, fallback: string) =>
    say.quote(
      (serverId ? await serverNameNow(ctx, serverId) : null) ?? fallback,
    )

  switch (ask.kind) {
    case "call": {
      const tier = view.serverId
        ? await toolTier(ctx, view.serverId, view.tool)
        : null
      say.add(
        `Use ${toolWords(say, view.tool, view.serverName)}${tier ? `, ${TIER_WORDS[tier]}` : ""}.`,
      )
      if (ask.restoreKept) {
        say.rest().add("Values kept from the assistant are put back in it.")
      }
      // Base64 of a command's input: the page shows the text it is.
      if (ask.server.kind === "ssh" && ask.args.stdin_base64) say.vague()
      // A ref or a point says nothing of what is there, "Buy" or "Delete".
      if (
        ask.server.kind === "browser" &&
        (UNNAMED_ACTS.has(view.tool) ||
          UNNAMED_TARGETS.some((key) => ask.args[key] !== undefined))
      ) {
        say.vague()
      }
      if (ask.server.kind === "wrapper") {
        if (view.serverId) {
          await wrapperFacts(ctx, view.serverId, view.tool, say)
        } else {
          say.rest()
        }
      }
      if (ask.sender?.email) {
        const { email, name } = ask.sender
        say.add(
          `It goes from ${say.quote(email, MAX_KEY_FACT_VALUE_CHARS)}${name ? `, named ${say.quote(name)}` : ""}.`,
        )
      } else if (ask.sender !== undefined) {
        // No address, or one PCP could not tell: the page says which.
        say.rest()
      }
      say.args(ask.args, tier !== "read")
      return
    }
    case "run":
      say
        .rest()
        .add(
          `Run a program that may make ${ask.input.asked.reduce((sum, each) => sum + each.times, 0)} calls you have not allowed.`,
        )
      for (const each of ask.input.asked) {
        say.add(
          `Up to ${each.times} of ${toolWords(say, each.tool, each.serverName)}, ${TIER_WORDS[each.tier]}.`,
        )
        if (each.args) say.args(each.args)
      }
      return
    case "fetch":
      return fetchFacts(say, ask.input)
    case "browse":
      return browseFacts(say, ask.input)
    case "exit_use": {
      const { exitLabel, fetch, browse } = ask.input
      say.add(`Go out through your exit ${say.quote(exitLabel)}.`)
      if (fetch) fetchFacts(say, { ...fetch, exit: undefined })
      if (browse) browseFacts(say, { ...browse, exit: undefined })
      return
    }
    case "browser_handover":
      say.rest().add(`Take over a browser tab at ${say.site(ask.input.url)}.`)
      return
    case "secret_use": {
      const { secretName, origin, part } = ask.input
      say.add(
        `Type ${part === "username" ? "the login name of " : ""}your secret ${say.quote(secretName)} into a page at ${say.site(origin)}.`,
      )
      if (origin.startsWith("http:")) say.add("That page is not encrypted.")
      // A site it was never typed at may only sound like the right one.
      const secret = await resolveSecretRef(ctx, secretName, {
        kind: "browser_type",
      })
      if (!secret || !(await isBoundOrigin(ctx, secret.id, origin))) {
        say.vague()
      }
      return
    }
    case "secret_request": {
      const { name, origins } = ask.input
      say.rest().add(`Save a new secret, named ${say.quote(name)}.`)
      if (origins.length > 0) {
        say.add(
          `It may be typed at ${say.list(origins.map((each) => say.site(each)))}.`,
        )
      }
      return
    }
    case "secret_sites_change": {
      const { secretName, add, remove } = ask.input
      say.add(
        `Change the sites where your secret ${say.quote(secretName)} may be typed.`,
      )
      siteFacts(say, add, remove)
      return
    }
    case "secret_change": {
      const { action, secretName, edit, scope } = ask.input
      const name = say.quote(secretName)

      switch (action) {
        case "delete":
          say.add(`Delete your secret ${name}.`)
          return
        case "rotate":
          say.rest().add(`Give your secret ${name} a new value.`)
          return
        case "edit":
          say.add(`Change your secret ${name}.`).args(edit ?? {})
          return
        case "scope":
          say.add(`Change where your secret ${name} may be used.`)
          siteFacts(say, scope?.addSites ?? [], scope?.removeSites ?? [])
          if (scope?.addServers.length) {
            say.add(
              `Also for ${say.list(scope.addServers.map((each) => say.quote(each.name)))}.`,
            )
          }
          if (scope?.removeServers.length) {
            say.add(
              `No longer for ${say.list(scope.removeServers.map((each) => say.quote(each.name)))}.`,
            )
          }
          return
      }
      return
    }
    case "script_use": {
      const { site, script, reach = [] } = ask.input
      say.rest().add(`Run a script in the page at ${say.quote(site)}.`)
      if (reach.length > 0) {
        say.add(
          `It may also reach ${say.list(reach.map((each) => say.quote(each)))}.`,
        )
      }
      say.add(`The script: ${say.quote(script)}.`)
      return
    }
    case "tab_pace":
      say
        .rest()
        .add(
          `Use another pace than your limits allow in a browser tab at ${say.site(ask.input.url)}.`,
        )
      return
    case "limits_change":
      say
        .add(`Change the limits of ${say.quote(ask.input.serverName)}.`)
        .args(ask.input.proposed)
      return
    case "sign_in_change":
      say
        .rest()
        .add(
          `Change how PCP signs in to ${say.quote(ask.input.serverName)}, at ${say.site(ask.input.url)}.`,
        )
      return
    case "server_change": {
      const { action, serverName } = ask.input

      if (action === "remove") {
        say.add(`Remove ${say.quote(serverName)} from PCP.`)
        return
      }

      const { name, slug, description, toolDescriptions } = ask.input
      const { enabled, readOnly, disconnect, clearAlert } = ask.input
      say.add(`Change ${say.quote(serverName)}.`)
      if (enabled !== undefined) say.add(`Turn it ${enabled ? "on" : "off"}.`)
      if (disconnect) say.add("Forget its sign-in.")
      if (clearAlert) say.add("Clear its alert.")
      say.args({
        name,
        "short-name": slug,
        "read-only": readOnly,
        description,
        "tool-descriptions": toolDescriptions,
      })
      return
    }
    case "settings_change":
      say.add("Change PCP's settings.")
      for (const { key, before, after, tool } of ask.input.changes) {
        say.args({
          // A tool's own time has ids in its key.
          [tool ? "a-tool's-repeated-calls-time" : key]: after,
        })
        if (before !== null) say.rest()
      }
      return
    case "tool_groups_change":
      say
        .rest()
        .add(
          `Change the groups of ${toolWords(say, ask.input.tool, ask.input.serverName)}.`,
        )
      return
    case "note_change": {
      const { name, note } = ask.input
      say.add(
        note === null
          ? `Remove your note on ${say.quote(name)}.`
          : `Save a note of yours on ${say.quote(name)}: ${say.quote(note)}.`,
      )
      return
    }
    case "token_group_change": {
      const { group, base, add, remove } = ask.input
      const names = (list: Array<{ name: string }>) =>
        say.list(list.map((each) => say.quote(each.name)))
      say
        .rest()
        .add(
          base
            ? `Make a group of assistants, ${say.quote(group.name)}, with the permissions of ${say.quote(base.name)}.`
            : `Change who is in the group ${say.quote(group.name)}.`,
        )
      if (add.length > 0) say.add(`Add ${names(add)}.`)
      if (remove.length > 0) say.add(`Take out ${names(remove)}.`)
      return
    }
    case "token_change": {
      const { action, tokenName, name } = ask.input
      say.add(
        action === "revoke"
          ? `Revoke the access of ${say.quote(tokenName)}.`
          : `Rename the access ${say.quote(tokenName)} to ${say.quote(name ?? "")}.`,
      )
      return
    }
    case "met_sites_clear":
      say.add(
        `Clear the sites without a level that ${ask.input.tokens === "all" ? "all assistants" : "this assistant"} reached for.`,
      )
      return
    case "knock_trust":
      say
        .rest()
        .add("Let knocks on this phone approve requests, on PCP's page only.")
      return
    case "pcp_update":
      say
        .rest()
        .add(
          `Install PCP ${say.quote(ask.input.to)} in place of ${say.quote(ask.input.from)}, and restart it.`,
        )
      return
    case "register": {
      const { mail, calendar, endpoint, name, url, authType } = ask.input
      const what = mail
        ? "mail account"
        : calendar
          ? "calendar account"
          : endpoint
            ? "API endpoint"
            : "server"
      say.rest().add(`Add the ${what} ${say.quote(name)} at ${say.site(url)}.`)
      if (authType !== "none") say.add("PCP signs in there for you.")
      if ((mail ?? calendar ?? endpoint)?.readOnly) say.add("It can only read.")
      return
    }
    case "endpoint_change": {
      const { serverId, name, description, readOnly, detach } = ask.input
      say.rest().add(`Change ${await nameOf(serverId, "an API endpoint")}.`)
      if (detach) say.add("Give it a definition of its own.")
      say.args({ name, "read-only": readOnly, description })
      return
    }
    case "wrapper_change": {
      const { action, serverId, name } = ask.input
      const current = await nameOf(serverId, name)

      switch (action) {
        case "create":
          say
            .rest()
            .add(
              `Make a new wrapper, ${say.quote(name)}, whose programs call your tools.`,
            )
          return
        case "delete":
          say.add(`Delete the wrapper ${current}.`)
          return
        case "detach":
          say.add(`Give the wrapper ${current} a definition of its own.`)
          return
        case "update":
          say.rest().add(`Change the wrapper ${current}.`)
          return
      }
      return
    }
    case "service_change": {
      const { input } = ask
      const name = say.quote(input.name)

      if (isServiceUpdate(input)) {
        say
          .rest()
          .add(
            `Update the service ${name} on ${say.quote(input.host.name)} to another image.`,
          )
      } else if (isServiceAccess(input)) {
        say
          .rest()
          .add(
            input.give
              ? `Give the service ${name} access to PCP.`
              : `Take the access to PCP away from the service ${name}.`,
          )
      } else if (isServicePublic(input)) {
        say
          .rest()
          .add(
            input.give
              ? `Give the service ${name} a public address.`
              : `Take the public address away from the service ${name}.`,
          )
      } else if (isServiceAuto(input)) {
        const { set } = input
        say
          .rest()
          .add(
            set && !set.paused
              ? `Let PCP update the service ${name} by itself, without asking you, to images of ${say.quote(set.image, MAX_KEY_FACT_VALUE_CHARS)} built by ${say.quote(set.repository)}.`
              : `${set ? "Pause" : "Turn off"} the automatic updates of the service ${name}.`,
          )
      } else if (isServiceSettings(input)) {
        say.rest().add(`Change the service ${name}.`)
        if (input.change.auth) {
          const { env, header } = input.change.auth.to
          say.add(
            `PCP then sends it the secret of ${say.quote(env)} in ${say.quote(header)}.`,
          )
        }
        folderFacts(say, input.change.folders)
      } else {
        say
          .rest()
          .add(
            `Install and run the service ${name} on ${say.quote(input.host.name)}.`,
          )
        const { image } = input.definition
        if (image) {
          say.add(`Its image: ${say.quote(image, MAX_KEY_FACT_VALUE_CHARS)}.`)
        }
        folderFacts(say, input.folders)
      }
      return
    }
    case "memory_share":
      say
        .add(
          `Share a memory with all your assistants: ${say.quote(ask.input.path)}.`,
        )
        .add(`Its text: ${say.quote(ask.input.text)}.`)
      if (ask.input.always) say.add("Read in every conversation.")
      return
    case "memory_change": {
      const { before, after } = ask.input

      if (after === null) {
        say.add(`Delete the shared memory ${say.quote(before.path)}.`)
        return
      }

      say.add(`Change the shared memory ${say.quote(before.path)}.`)
      if (after.path !== before.path) {
        say.add(`Rename it to ${say.quote(after.path)}.`)
      }
      if (after.text !== before.text) {
        say.rest().add(`Its new text: ${say.quote(after.text)}.`)
      }
      return
    }
    case "skill_change": {
      const { before, after, share } = ask.input

      if (after === null) {
        say.add(`Delete the skill ${say.quote(before?.name ?? "")}.`)
        return
      }

      say
        .rest()
        .add(
          share
            ? `Share the skill ${say.quote(after.name)} with all your assistants.`
            : before === null
              ? `Add the skill ${say.quote(after.name)}.`
              : `Change the skill ${say.quote(before.name)}.`,
        )
      if (before && before.name !== after.name) {
        say.add(`Rename it to ${say.quote(after.name)}.`)
      }
      return
    }
    case "repo_change":
      say
        .rest()
        .add(
          `Apply a change from the repository ${say.quote(ask.input.repo)}, at ${say.quote(ask.input.path)}.`,
        )
      return
    case "repo_share":
      say
        .rest()
        .add(
          `Push one of your items to the repository ${say.quote(ask.input.repo)}, at ${say.quote(ask.input.root)}.`,
        )
      return
    case "repo_link":
      say
        .rest()
        .add(
          ask.input.action === "link"
            ? `Link the repository ${say.quote(`${ask.input.coords.owner}/${ask.input.coords.name}`)}, to ${ask.input.access === "read" ? "read" : "read and push to"}.`
            : `${ask.input.action === "unlink" ? "Unlink" : "Sync"} a linked repository: ${say.quote(ask.input.shown.title)}.`,
        )
      return
    case "access": {
      const { levels, tiers = [], rules = [], phone } = ask.input
      say.add(
        phone
          ? `Change what your phone ${say.quote(phone.name)} may use.`
          : "Change what this assistant may use.",
      )
      for (const access of ["allowed", "ask", "blocked"] as const) {
        const named = levels.filter((level) => level.access === access)
        const tools: string[] = []

        for (const { serverId, tool } of named.slice(0, MAX_FACT_ITEMS)) {
          tools.push(
            `${say.quote(words(tool))} of ${await nameOf(serverId, "a server")}`,
          )
        }

        if (named.length > 0) {
          say.add(`${ACCESS_WORDS[access]}: ${say.list(tools, named.length)}.`)
        }
      }
      if (tiers.length > 0) {
        say.rest().add(`Change the tier of ${tiers.length} tools.`)
      }
      if (rules.length > 0) {
        say
          .rest()
          .add(`Change your AI agent's rules for ${rules.length} tools.`)
      }
      return
    }
  }
}

const ACCESS_WORDS = {
  allowed: "Without asking you",
  ask: "Asking you each time",
  blocked: "Blocked",
} as const

function siteFacts(
  say: Facts,
  add: Array<{ origin: string; subdomains: boolean }>,
  remove: string[],
): void {
  if (add.length > 0) {
    say.add(
      `Also at ${say.list(add.map(({ origin, subdomains }) => `${say.site(origin)}${subdomains ? " and every site under it" : ""}`))}.`,
    )
  }
  if (remove.length > 0) {
    say.add(`No longer at ${say.list(remove.map((each) => say.site(each)))}.`)
  }
}
