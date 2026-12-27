import type { VaultBrowser, Tab } from "./runtime"
import { ACTION_TIMEOUT_MS } from "./limits"
import { bounded } from "./queue"

/**
 * Which documents of a tab an assistant's script ran in (evaluate.ts), and
 * which ones PCP typed a secret into (call.ts typeSecret): a document has
 * one or the other, never both, since what a script leaves in a page (a
 * listener, a timer) goes on for as long as the document does.
 *
 * A document is known by its loader's id, as DevTools names it: a new one
 * for every load, the same through history.pushState, document.open and a
 * javascript: address, and the same again when Chromium brings a page back
 * as it was (its back/forward cache).
 *
 * A window a page opened and that page can reach into each other's
 * documents, whichever they show by then, so they share one PageTraces: once
 * a script ran in either, neither takes a secret, until the tab is reset
 * (runtime.ts pageParts gives a new page its own).
 *
 * In memory with the page, never stored: ids and secrets' names only.
 */
export type PageTraces = {
  /** Documents a script ran in. */
  scripted: Set<string>
  /** Documents a secret was typed into, and its name. */
  typed: Map<string, string>
  /** A script ran in any document of these pages. */
  ran: boolean
  /** The pages are more than one: a window and the page that opened it. */
  shared: boolean
}

export function newTraces(): PageTraces {
  return { scripted: new Set(), typed: new Map(), ran: false, shared: false }
}

/** The document the tab's main frame shows now. */
export async function shownDocument(tab: Tab): Promise<string> {
  const { frameTree } = await bounded(
    tab.cdp.send("Page.getFrameTree"),
    ACTION_TIMEOUT_MS,
    "Page.getFrameTree",
  )
  return frameTree.frame.loaderId
}

/** Whether what a script left may still run where the tab's document is. */
export function scriptedDocument(tab: Tab, document: string): boolean {
  const { scripted, shared, ran } = tab.traces
  return scripted.has(document) || (shared && ran)
}

/**
 * Notes that a script runs, or ran, in the document the tab shows. One that
 * cannot be read counts for every document of the page from then on.
 */
export async function noteScript(tab: Tab): Promise<void> {
  const { traces } = tab
  traces.ran = true

  try {
    traces.scripted.add(await shownDocument(tab))
  } catch {
    traces.shared = true
  }
}

/**
 * The name of a secret PCP typed into the document the tab shows, or into
 * the one a window it shares its traces with shows; null for none.
 */
export async function typedDocument(
  vault: VaultBrowser | null,
  tab: Tab,
): Promise<string | null> {
  const { traces } = tab
  if (traces.typed.size === 0) return null

  const others = [...(vault?.tabs.values() ?? [])].filter(
    (other) => other !== tab && other.traces === traces,
  )

  for (const one of [tab, ...others]) {
    const name = traces.typed.get(await shownDocument(one))
    if (name !== undefined) return name
  }

  return null
}
