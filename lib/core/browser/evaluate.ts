import { secretText } from "@kaperkunde/mcp"
import type { CallToolResult } from "@modelcontextprotocol/server"

import {
  allowedReach,
  decideScript,
  reachHosts,
  scriptReaches,
  scriptSiteOf,
  takeScriptOnce,
} from "../browser-scripts"
import type { VaultContext } from "../context"
import { isPcpSite } from "../fetch/fetch"
import { siteKey } from "../fetch/rules"
import { handleOf, type ResultKeeper } from "../tool-results"
import { familyError } from "../tools/family"
import { MAX_STRUCTURED_CHARS } from "../openapi/limits"
import { makeRedactor } from "../openapi/redact"
import { heldSecret, heldValues, maskTyped, typedShown, UNREAD } from "./held"
import {
  EVALUATE_INLINE_CHARS,
  EVALUATE_TIMEOUT_MS,
  MAX_EVALUATE_RESULT_CHARS,
  MAX_MASKED_FRAMES,
} from "./limits"
import { bounded } from "./queue"
import {
  closeTab,
  runningBrowser,
  tabTitle,
  withVault,
  type ScriptRun,
  type Tab,
} from "./runtime"
import { noteScript, typedDocument } from "./traces"
import { OwnerNeeded } from "./types"

/**
 * evaluate: an assistant's JavaScript, run in a tab's page. It is the one
 * way a script of an assistant's runs there, and so the one tool that can
 * read what the page holds (its cookies that scripts see, its storage):
 *
 * - Destructive, and asked of the owner per site: unless they allowed
 *   scripts at the tab's site for the token (browser-scripts.ts), or let
 *   this very script run once, it throws OwnerNeeded, a `script_use`
 *   request that shows them the site, the page and the whole script.
 * - Refused in a document PCP typed a secret into (traces.ts), whatever its
 *   fields hold now, and while the page shows one (held.ts), as screenshot
 *   is. The other way round, type puts no secret into a document a script
 *   ran in: it takes the page loaded anew.
 * - While it runs, the tab reaches its own site's registrable domain (any
 *   host of the same eTLD+1, never an IP address, localhost, a public suffix
 *   or PCP's own address) and the extra hosts the owner allowed for the
 *   site (browser-scripts.ts scriptReaches); the tab's DevTools session
 *   pauses every request its frames and workers make and fails the ones to
 *   any other site; the gate (runtime.ts mayOpen) keeps its main
 *   frame and popups there, a popup it opens is closed, and the proxies
 *   hold every new connection to another site until it is done, then
 *   refuse the ones it reached for (a WebSocket, which request interception
 *   does not see). What it starts that outlives it (a timer) goes on as the
 *   page's own would, for as long as the document does.
 * - Bounded in time (EVALUATE_TIMEOUT_MS: its own work, and any promise it
 *   returns), its result as JSON with what PCP typed as a secret shown as
 *   [secret: name], and a long one kept for the token as a result
 *   (tool-results.ts), answered as its handle.
 *
 * The script runs in the page's own world, as the page's scripts do, with
 * DevTools' Runtime.evaluate (which needs no Runtime.enable, so nothing of
 * it shows to the page but what the script itself does).
 */

const GROUP = "pcp-evaluate"

type Remote = {
  type: string
  subtype?: string
  value?: unknown
  unserializableValue?: string
  description?: string
  objectId?: string
}

type Evaluated = {
  result: Remote
  exceptionDetails?: {
    text: string
    exception?: { description?: string }
    lineNumber?: number
  }
}

function thrown(details: NonNullable<Evaluated["exceptionDetails"]>): string {
  return (details.exception?.description ?? details.text).slice(0, 2_000)
}

/** The value a result stands for, as JSON can carry it. */
async function valueOf(tab: Tab, remote: Remote): Promise<unknown> {
  if (remote.unserializableValue !== undefined) {
    return remote.unserializableValue
  }

  if (!remote.objectId) {
    return remote.type === "undefined" ? undefined : remote.value
  }

  const byValue = (await tab.cdp
    .send("Runtime.callFunctionOn", {
      objectId: remote.objectId,
      functionDeclaration: "function () { return this }",
      returnByValue: true,
      objectGroup: GROUP,
    })
    .catch(() => null)) as Evaluated | null

  // A value DevTools cannot hand over whole (a node, a cycle): in words.
  return byValue && !byValue.exceptionDetails
    ? byValue.result.value
    : `[${remote.description ?? remote.type}]`
}

/** The script's result: run, a function called, a promise awaited. */
async function run(tab: Tab, script: string): Promise<Evaluated> {
  const first = (await tab.cdp.send("Runtime.evaluate", {
    expression: script,
    // Statements and top-level await, as DevTools' console takes them.
    replMode: true,
    awaitPromise: true,
    objectGroup: GROUP,
    timeout: EVALUATE_TIMEOUT_MS,
  })) as Evaluated

  if (first.exceptionDetails) {
    return first
  }

  // A promise as the last value is not awaited in this mode: await it.
  if (first.result.subtype === "promise") {
    return (await tab.cdp.send("Runtime.awaitPromise", {
      promiseObjectId: first.result.objectId!,
    })) as Evaluated
  }

  if (first.result.type !== "function") {
    return first
  }

  return (await tab.cdp.send("Runtime.callFunctionOn", {
    objectId: first.result.objectId!,
    functionDeclaration: "async function () { return await this() }",
    awaitPromise: true,
    objectGroup: GROUP,
  })) as Evaluated
}

type Paused = {
  requestId: string
  request: { url: string }
}

/**
 * Runs `work` with the tab kept to what the script may reach (`reaches`):
 * its requests elsewhere refused, its popups closed, and the proxies holding connections
 * elsewhere until it is done. Answers with the hosts it reached for.
 */
async function keptAtSite<T>(
  vaultId: string,
  tab: Tab,
  site: string,
  extras: ReadonlySet<string>,
  work: () => Promise<T>,
): Promise<{ value: T; reached: string[] }> {
  const publicUrl = runningBrowser(vaultId)?.publicUrl ?? undefined
  const reaches = (host: string) =>
    scriptReaches(site, host, extras) &&
    !isPcpSite(new URL(`https://${host}`), publicUrl)
  // The session it began with: a tab reopened meanwhile has another.
  const { cdp } = tab
  let finish = () => {}
  const reached = new Set<string>()
  const script: ScriptRun = {
    site,
    reaches,
    refused: new Set(),
    listeners: new Set(),
    done: new Promise<void>((resolve) => {
      finish = resolve
    }),
  }
  const elsewhere = (address: string): string | null => {
    try {
      const url = new URL(address)
      if (!/^(https?|wss?):$/.test(url.protocol)) return null
      const other = siteKey(url)
      return reaches(other) ? null : other
    } catch {
      return null
    }
  }
  const onPaused = (event: Paused) => {
    const host = elsewhere(event.request.url)
    if (host) reached.add(host)
    void (
      host
        ? cdp.send("Fetch.failRequest", {
            requestId: event.requestId,
            errorReason: "BlockedByClient",
          })
        : cdp.send("Fetch.continueRequest", { requestId: event.requestId })
    ).catch(() => {})
  }
  const onSocket = ({ url }: { url: string }) => {
    const host = elsewhere(url)
    if (!host) return
    reached.add(host)
    script.refused.add(host)
    for (const listener of script.listeners) listener()
  }
  const popupsBefore = tab.popups.length

  tab.script = script
  cdp.on("Fetch.requestPaused", onPaused)
  cdp.on("Network.webSocketCreated", onSocket)

  try {
    await bounded(
      cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      }),
      EVALUATE_TIMEOUT_MS,
      "Fetch.enable",
    )
    return { value: await work(), reached: [...reached] }
  } finally {
    await cdp.send("Fetch.disable").catch(() => {})
    // A moment for what it opened elsewhere to close before the proxies
    // let held connections go.
    if (reached.size > 0) await new Promise((r) => setTimeout(r, 100))
    cdp.off("Fetch.requestPaused", onPaused)
    cdp.off("Network.webSocketCreated", onSocket)
    await closePopupsSince(vaultId, tab, popupsBefore)
    if (tab.script === script) tab.script = null
    finish()
  }
}

/** Popups the tab took in while the script ran: closed. */
async function closePopupsSince(
  vaultId: string,
  tab: Tab,
  before: number,
): Promise<void> {
  const vault = runningBrowser(vaultId)
  const notes = tab.popups.splice(before)

  for (const note of notes) {
    const popup = note.tabId ? vault?.tabs.get(note.tabId) : undefined
    if (vault && popup) {
      await withVault(vault, () => closeTab(vault, popup)).catch(() => {})
    }
  }
}

export type EvaluateScope = {
  ctx: VaultContext
  vaultId: string
  tokenId: string
  serverId: string
  keep?: ResultKeeper
}

function refused(message: string): CallToolResult {
  return familyError(message, "state")
}

/** The result as the answer carries it: JSON, secrets masked, bounded. */
function shown(
  tab: Tab,
  value: unknown,
  held: Array<{ name: string; value: string }>,
): { text: string; cut: boolean } {
  let text: string

  try {
    text = value === undefined ? "undefined" : JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }

  let masked = maskTyped(tab.page, text)

  for (const { name, value: secret } of held) {
    masked = makeRedactor([secret], { replacement: secretText(name) }).text(
      masked,
    )
  }

  return masked.length > MAX_EVALUATE_RESULT_CHARS
    ? { text: masked.slice(0, MAX_EVALUATE_RESULT_CHARS), cut: true }
    : { text: masked, cut: false }
}

/** Why no script runs in the tab, for a secret PCP typed; null for none. */
async function secretRefusal(
  scope: EvaluateScope,
  tab: Tab,
): Promise<string | null> {
  const held = await heldSecret(tab.page)

  if (held) {
    return `A field in tab ${tab.id} holds the secret "${held}", which PCP typed, so no script runs in this page. Go on to another page, or load this one anew (tabs action reset), first.`
  }

  const vault = runningBrowser(scope.vaultId)
  const typed = await typedDocument(vault, tab)

  if (typed) {
    return `PCP typed the secret "${typed}" into the page tab ${tab.id} shows, or into a window that shares it, so no script runs there, also once the field is empty. Go on to another page, or load this one anew (tabs action reset), first.`
  }

  const pages = [...(vault?.tabs.values() ?? [])]
    .filter((other) => other.tokenId === scope.tokenId)
    .map((other) => other.page)
  const shows = await typedShown(tab.page, pages)

  if (shows === UNREAD) {
    return `Tab ${tab.id}'s page could not be read to check it shows no secret PCP typed, so no script runs in it now. Try again in a moment; a page with more than ${MAX_MASKED_FRAMES} frames is never read in full, so go on to another page there.`
  }

  return shows
    ? `Tab ${tab.id} shows the secret "${shows}", which PCP typed, in its page, so no script runs in it while the page shows it.`
    : null
}

/** evaluate on the tab, in its turn (call.ts onTab). */
export async function evaluateInTab(
  scope: EvaluateScope,
  tab: Tab,
  script: string,
  reach: readonly string[] = [],
): Promise<CallToolResult> {
  const secret = await secretRefusal(scope, tab)
  if (secret) return refused(secret)

  const address = tab.page.url()
  const site = scriptSiteOf(address)

  if (!site) {
    return refused(
      `Tab ${tab.id} shows no page at a site, so the script was not run. Open one with navigate first.`,
    )
  }

  const level = await decideScript(scope.ctx, scope.tokenId, site)

  if (level === "blocked") {
    return refused(
      `The owner has blocked scripts at ${site} for this token, so the script was not run.`,
    )
  }

  const named = reachHosts(reach)

  if (!named) {
    return refused(
      "reach names hosts only (like api.example.com), at most 10, never an address, an IP address or localhost.",
    )
  }

  // The extra hosts the owner allowed for this site, and the ones this call
  // names that nothing allows yet: the owner is asked for those.
  const kept = await allowedReach(scope.ctx, scope.tokenId, site)
  const unasked = named.filter((host) => !scriptReaches(site, host, kept))
  const once = {
    tokenId: scope.tokenId,
    tabId: tab.id,
    site,
    script,
    reach: named,
  }

  if ((level !== "allowed" || unasked.length > 0) && !takeScriptOnce(once)) {
    throw new OwnerNeeded({
      kind: "script_use",
      input: {
        serverId: scope.serverId,
        tabId: tab.id,
        site,
        url: address,
        title: await tabTitle(tab),
        script,
        ...(unasked.length > 0 ? { reach: unasked } : {}),
      },
    })
  }

  // What the owner agreed to for this run, beside what they kept.
  const extras = new Set([...kept, ...named])

  // Noted before the script runs, and again after: the tab may have opened
  // another document by the time it did. A secret typed meanwhile into a
  // window that shares the page still keeps it from running.
  await noteScript(tab)
  const since = await typedDocument(runningBrowser(scope.vaultId), tab)

  if (since) {
    return refused(
      `PCP typed the secret "${since}" into a window that shares tab ${tab.id}'s page, so the script was not run.`,
    )
  }

  let outcome: { value: Evaluated; reached: string[] }
  const started = Date.now()

  try {
    outcome = await keptAtSite(scope.vaultId, tab, site, extras, () =>
      bounded(run(tab, script), EVALUATE_TIMEOUT_MS + 1_000, "evaluate"),
    )
    await noteScript(tab)
  } catch (error) {
    await tab.cdp.send("Runtime.terminateExecution").catch(() => {})
    await noteScript(tab)
    await tab.cdp
      .send("Runtime.releaseObjectGroup", { objectGroup: GROUP })
      .catch(() => {})
    // Chromium answers a script its timeout stopped with an internal
    // error, so the time it took says it.
    const timedOut =
      Date.now() - started >= EVALUATE_TIMEOUT_MS ||
      /Timeout \d+ms exceeded|terminated/i.test(
        error instanceof Error ? error.message : String(error),
      )

    return refused(
      timedOut
        ? `The script did not finish within ${EVALUATE_TIMEOUT_MS / 1000} seconds, so it was stopped.`
        : `The script could not run: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300)}`,
    )
  }

  const lead = [
    `Tab ${tab.id}: ran the script at ${site}.`,
    ...(outcome.reached.length > 0
      ? [
          `It reached for sites it may not reach (only ${site}'s own domain and what the owner allowed), which were refused while it ran: ${outcome.reached.slice(0, 10).join(", ")}.`,
        ]
      : []),
  ]

  if (outcome.value.exceptionDetails) {
    await tab.cdp
      .send("Runtime.releaseObjectGroup", { objectGroup: GROUP })
      .catch(() => {})

    if (/terminated/i.test(thrown(outcome.value.exceptionDetails))) {
      return refused(
        `The script did not finish within ${EVALUATE_TIMEOUT_MS / 1000} seconds, so it was stopped.`,
      )
    }

    return familyError(
      [...lead, `It threw: ${thrown(outcome.value.exceptionDetails)}`].join(
        "\n",
      ),
      "state",
    )
  }

  const value = await valueOf(tab, outcome.value.result)
    .catch(
      () =>
        `[${outcome.value.result.description ?? outcome.value.result.type}]`,
    )
    .finally(() =>
      tab.cdp
        .send("Runtime.releaseObjectGroup", { objectGroup: GROUP })
        .catch(() => {}),
    )
  const result = shown(tab, value, (await heldValues(tab.page)).values)
  const cutNote = result.cut
    ? ` (the first ${MAX_EVALUATE_RESULT_CHARS.toLocaleString("en")} characters: the rest was dropped)`
    : ""

  if (result.text.length > EVALUATE_INLINE_CHARS && scope.keep) {
    const kept = await scope.keep({
      text: result.text,
      mediaType: "application/json",
      name: "evaluate.json",
      serverId: scope.serverId,
      toolName: "evaluate",
    })

    const answer = {
      tab: tab.id,
      site,
      result: handleOf(kept, result.text.slice(0, 200)),
      ...(outcome.reached.length > 0 ? { reached: outcome.reached } : {}),
      ...(result.cut ? { cut: cutNote.trim() } : {}),
    }

    return {
      content: [
        {
          type: "text",
          text: [
            ...lead,
            `Its result is ${result.text.length.toLocaleString("en")} characters of JSON${cutNote}, kept for you: result is its handle; read it with read_result, or pass the handle where a tool takes text.`,
          ].join("\n"),
        },
        { type: "text", text: JSON.stringify(answer, null, 2) },
      ],
      structuredContent: answer,
    }
  }

  // The answer is JSON, {tab, site, result}, as text and as structured
  // content, so `keep` can hold one part of the result (#186); the line of
  // words before it says what ran. The result is the masked text read
  // back: what was masked or cut stays a string.
  let parsed: unknown = result.text

  if (!result.cut && result.text !== "undefined") {
    try {
      parsed = JSON.parse(result.text) as unknown
    } catch {
      parsed = result.text
    }
  }

  const answer = {
    tab: tab.id,
    site,
    ...(result.text === "undefined" ? {} : { result: parsed }),
    ...(outcome.reached.length > 0 ? { reached: outcome.reached } : {}),
    ...(result.cut ? { cut: cutNote.trim() } : {}),
  }
  const json = JSON.stringify(answer, null, 2)

  return {
    content: [
      { type: "text", text: lead.join("\n") },
      { type: "text", text: json },
    ],
    ...(json.length <= MAX_STRUCTURED_CHARS
      ? { structuredContent: answer }
      : {}),
  }
}
