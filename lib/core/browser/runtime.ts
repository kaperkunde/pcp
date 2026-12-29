import { randomBytes } from "node:crypto"
import path from "node:path"

import type {
  Browser,
  BrowserContext,
  CDPSession,
  Dialog,
  Page,
} from "patchright-core"

import type { VaultContext } from "../context"
import { PcpError } from "../errors"
import { closePendingRequests } from "../permission-close"
import { isPcpSite } from "../fetch/fetch"
import { resolveFetchAccess, siteKey, type FetchRuleSet } from "../fetch/rules"
import {
  isOwnAddress,
  isPublicAddress,
  resolvesPrivate,
} from "../openapi/address"
import { loadResourceLimits, resourceLimits } from "../resources/state"
import { watchDocuments, type DocumentWatch } from "./challenge"
import {
  acquireDisplay,
  displayRenderer,
  type Renderer,
  type VirtualDisplay,
} from "./display"
import { watchLogs } from "./devtools"
import {
  openDownloads,
  openerOf,
  takeDocument,
  wantsDocument,
  watchDownloads,
  type Downloads,
} from "./downloads"
import { chromiumExecutable } from "./executable"
import { watchFavicon } from "./favicon"
import { carrySecrets } from "./held"
import { handoverWaiting, waitIdle } from "./idle"
import type { ExitDialer } from "../exits/dial"
import {
  contextOptions,
  keepOffScreen,
  launchOptions,
  modesToTry,
  newBrowserContext,
  openPage,
  proxiedContextOptions,
  rememberDefaultContext,
  wantedMode,
  type BrowserMode,
} from "./launch"
import {
  ACTION_TIMEOUT_MS,
  BROWSER_LOCK_DEADLINE_MS,
  DIALOG_DISMISS_MS,
  MAX_SOLVES,
  MAX_TABS,
  MAX_WINDOW_NOTES,
  NAVIGATION_TIMEOUT_MS,
  PERSISTENT_SAVE_INTERVAL_MS,
  PROFILE_SAVE_INTERVAL_MS,
  PROFILE_SAVE_TIMEOUT_MS,
  LISTED_TITLE_TIMEOUT_MS,
  TITLE_TIMEOUT_MS,
} from "./limits"
import {
  loadPersistentArchive,
  markPersistentOverLimit,
  memoryBase,
  readPersistentSites,
  readRunningProfile,
  restoreCookies,
  storePersistentArchive,
} from "./persistent"
import { usesPersistentProfile, type PersistentSite } from "./persistent-sites"
import { loadProfile, newContextFromProfile, saveProfile } from "./profile"
import { writeProfile, type ProfileArchive } from "./profile-archive"
import { readBrowserRegion, resolveRegion, type ResolvedRegion } from "./region"
import { makeScratchDir, removeScratchDir } from "./scratch"
import { shareSignIns, type SharedSignIns } from "./shared-sign-ins"
import {
  startBrowserProxy,
  type AddressVerdict,
  type BrowserProxy,
} from "./proxy"
import { bounded, inLane, newLane, type Lane, type LaneOptions } from "./queue"
import type { TabRun } from "./sweep"
import { newTraces, type PageTraces } from "./traces"
import { noteTrail } from "./trail"
import type { TabControl, TabView } from "./types"
import { requireFeature } from "../edition"

/**
 * The browser's running side: one Chromium per vault, started on first use
 * and closed after the owner's idle minutes (Settings → Resources) with
 * nothing happening and no hand-over waiting (idle.ts), its tabs, and who
 * drives each. It runs with windows on PCP's virtual display where there is
 * one (display.ts: the container image), with a window of its own kept off
 * the screen in the desktop app, or headless (launch.ts). One per process,
 * kept on globalThis because the gateway, the Server Actions and the route
 * handlers are bundled apart and would otherwise each have their own copy of
 * this module.
 *
 * The browser keeps nothing on disk: its context is in memory, started
 * from the vault's saved profile (profile.ts) and saved back while a
 * request holds the vault's key. The idle close has no key, so it saves
 * nothing: what a page changed on its own since the last save is lost.
 *
 * The sites the owner chose for the persistent profile (#205,
 * persistent.ts) open in Chromium's own default context instead, a real
 * profile on a folder in memory (a tmpfs), unpacked from its encrypted
 * archive as the browser starts and removed as it closes. Chromium is then
 * started with that folder (launchPersistentContext), and the snapshot
 * context, the exits' and web_fetch's are made beside it as before: one
 * Chromium, one proxy, one gate. The blank page Chromium opens in it stays,
 * never a tab: it keeps the profile's window open, without which Chromium
 * would quit with its last tab. The address PCP opens in a tab decides its context
 * (placeTab, persistent-sites.ts); what a page does itself stays in its
 * tab's. Its archive is saved with the snapshot (saveVaultProfile), and the
 * idle close leaves a browser whose persistent profile changed since its
 * last save open, for the next request with the key to save and close
 * (settleIdleBrowser).
 * Downloads are refused but while a download call waits for one
 * (downloads.ts), whose file is read off the scratch folder and removed
 * before the call answers.
 *
 * Private addresses (the owner's network) are reached only from a context
 * whose every tab may reach them, since a proxy knows which context a
 * connection is for and not which tab: each context has its own proxy, and
 * the snapshot context's never lets a private address through. A tab whose
 * token has the line opens an address that is private in the private
 * context (PrivateContext) instead, which starts from the same sign-ins and
 * shares them (shared-sign-ins.ts); as with the persistent profile, the
 * address PCP opens decides (placementOf), and what a page does itself
 * stays in its tab's context. recomputePrivate closes a context to private
 * addresses while any tab in it may not reach them.
 *
 * Every connection goes through PCP's proxy (proxy.ts), and every page a
 * tab's main frame opens passes the gate here first: the sites the token
 * that drives the tab may reach (its web fetch lines), the sites the owner
 * allowed for this tab, or anything while the owner drives it. PCP's own
 * site never.
 *
 * Work waits its turn per tab (queue.ts): the calls on one tab run one at
 * a time, each for at most its deadline, and a tab whose call passes it
 * is reopened at its address (reopenTab). Only what changes the set of
 * tabs (opening and closing one, taking a popup in, closing the browser)
 * holds the whole browser, briefly (withVault).
 *
 * Besides its tabs, the browser reads pages for web_fetch when a site
 * checks its visitors first (solve.ts): each in a page of a context made for
 * them (one for the requests that may reach private addresses, one for the
 * others), which starts from none of the vault's sign-ins and is never
 * saved, and which the gate lets open its one site and nothing else. Such
 * a page is not a tab: no token or owner sees, drives or lists it.
 *
 * A tab opened with an exit (lib/core/exits/) is in a context of the
 * exit's, made with the first such tab and closed with the last: it starts
 * from none of the vault's sign-ins, is never saved, and its connections go
 * through a proxy of its own (proxy.ts with `connect`) that leaves from the
 * exit. The gate decides its pages like any tab's.
 *
 * While a tab runs an assistant's script (evaluate.ts, `script`), the gate
 * lets its main frame and its popups open its own site only, a popup it
 * opens is closed as it comes, and the proxies hold every new connection
 * to a site it may not reach (its own registrable domain and what the owner
 * allowed, `reaches`) until the script is done (admitConnection).
 */

/**
 * A window a tab's page opened (a popup), said in the tab's next answer:
 * its address, the tab it became, and how it ended if it has (closed
 * itself, refused by the gate, or closed by PCP). Known from the moment
 * Chromium made it (downloads.ts WindowHooks), so a window that closed
 * before it became a tab is still named.
 */
export type PopupNote = {
  /** Its target (and main frame) as DevTools names it. */
  targetId: string
  /** The last address it was opening or showed; "" while it is blank. */
  url: string
  /** The tab it became, once it did. */
  tabId: string | null
  /** When PCP first heard of it. */
  openedAt: number
  ended:
    | null
    | { by: "itself" }
    | { by: "gate"; host: string }
    | { by: "pcp"; why: string }
}

/**
 * An assistant's script running in a tab (evaluate.ts): the site it may
 * reach, the hosts it reached for elsewhere (refused once it is done), and
 * when it is done.
 */
export type ScriptRun = {
  /** siteKey of the tab's page; refused holds sites in the same form. */
  site: string
  /**
   * Whether the script may reach a host (siteKey): its own site's
   * registrable domain and what the owner allowed (browser-scripts.ts
   * scriptReaches), never PCP's own address. The main frame and popups
   * stay at `site` itself.
   */
  reaches: (host: string) => boolean
  refused: Set<string>
  /** Told when a site joins `refused`: a held connection there is refused at once. */
  listeners: Set<() => void>
  done: Promise<void>
}

/** The exit a tab goes out through. */
export type TabExit = { id: string; name: string; label: string }

/**
 * What a context's proxy lets its tabs reach: private addresses only while
 * every tab in the context may (recomputePrivate).
 */
type PrivateReach = { proxy: BrowserProxy; privateAllowed: boolean }

/**
 * A context whose tabs go out through one exit, and its proxy. An exit has
 * one for tabs that may reach private addresses (on the exit's side) and
 * one for those that may not.
 */
export type ExitContext = PrivateReach & {
  exit: TabExit
  context: Promise<BrowserContext>
  /** The exit's keyless side, renewed by every call on one of its tabs. */
  dialer: ExitDialer
  /** The one for tabs that may reach private addresses. */
  private: boolean
}

/**
 * The context of tabs at a private address: made with the first, from the
 * snapshot context's sign-ins, which it shares from then on
 * (shared-sign-ins.ts), and kept while the browser runs.
 */
export type PrivateContext = PrivateReach & {
  context: BrowserContext
  signIns: SharedSignIns
}

/** A context web_fetch's pages open in, and its proxy. */
type FetchContext = { context: BrowserContext; proxy: BrowserProxy }

/** Which context a tab without an exit is in: neither is the snapshot's. */
export type Placement = { persistent: boolean; private: boolean }

export type Tab = {
  id: string
  page: Page
  cdp: CDPSession
  mainFrameId: string
  /** "owner", or the name of the token that opened it. */
  openedBy: string
  /**
   * The token whose tab it is, and the only one that sees or drives it:
   * the one that opened it (or the tab a popup came from), or the one the
   * owner last handed it to. It stays while the owner holds the tab, as the
   * one Hand back offers first. Null for a tab the owner opened and no
   * token had yet.
   */
  tokenId: string | null
  /** That token's web fetch lines, as last read. */
  rules: FetchRuleSet | null
  /** That token may reach private addresses. */
  privateAllowed: boolean
  /** The exit its pages go out through; null for PCP's own address. */
  exit: TabExit | null
  /** Its pages are in the persistent profile (#205), not the snapshot. */
  persistent: boolean
  /**
   * Its pages are in the context that may reach private addresses: the
   * private context, or its exit's own such one.
   */
  private: boolean
  /** Sites the owner allowed once for this tab, open while it is. */
  allowedHosts: Set<string>
  control: TabControl
  /** The owner holds the tab for an assistant's hand-over, since then. */
  handoverSince: number | null
  /**
   * The hand-over and pace requests asked about this tab
   * (noteHandoverRequest): closed when the tab closes, so none waits for a
   * tab that is gone.
   */
  handoverRequests: Set<string>
  /** The last site the gate kept the main frame from opening. */
  lastBlocked: string | null
  /**
   * Its page's icon as a data: address, as Chromium loaded it for the page
   * (favicon.ts); null until then, and for a page without one.
   */
  favicon: string | null
  /** The title last read, and the address it was read at. */
  lastTitle: { url: string; title: string } | null
  dialog: Dialog | null
  /**
   * A file the page offered while no download call waited (refused), by
   * the name it gave: said in the next answer, then forgotten.
   */
  offeredFile: string | null
  /** What its main frame shows, and whether that is a site's check. */
  documents: DocumentWatch
  /** The calls on this tab, one at a time. */
  lane: Lane
  /**
   * The call whose turn on the lane it is now, and the run_code or wrapper
   * run it is made for (null for none); null between calls.
   */
  running: { runId: string | null } | null
  /**
   * The run_code or wrapper run whose call opened the tab (null for a call
   * outside any run, or the owner; a popup has its opener's): what tabs list
   * says opened it.
   */
  openedIn: TabRun | null
  /**
   * The run whose call used it last, and when that ended; null once a
   * call outside any run used it. A tab whose run ended is closed
   * (sweep.ts).
   */
  run: TabRun | null
  /**
   * Its page stopped responding (a call passed its deadline) or crashed:
   * it is reopened at its address, at once or on the next call.
   */
  unresponsive: boolean
  /** The page being reopened (reopenTab), which calls wait for. */
  reopening: Promise<Reopened> | null
  /** Windows its page opened (popups), said in its next answer. */
  popups: PopupNote[]
  /** Which of its documents had a script or a typed secret (traces.ts). */
  traces: PageTraces
  /** The assistant's script running in it now, if one is (evaluate.ts). */
  script: ScriptRun | null
  createdAt: number
  lastUsedAt: number
  /** The live view's state (screencast.ts) and the owner's input (input.ts). */
  extra: Map<string, unknown>
}

/**
 * A page the browser reads for web_fetch (solve.ts): in the fetch context,
 * which holds none of the vault's sign-ins, and allowed to open one site.
 */
export type Solve = {
  page: Page
  /** Its context's. */
  proxy: BrowserProxy
  mainFrameId: string
  /** The site (siteKey: host, and a port that is not the default). */
  host: string
  /** That site's name as the proxy is asked to dial it. */
  hostname: string
  /** The token whose web_fetch it is may reach private addresses. */
  privateAllowed: boolean
  /** An address the gate kept the page from opening (another site). */
  refused: string | null
  documents: DocumentWatch
}

/**
 * The persistent profile (#205) while the browser runs: Chromium's own
 * default context, on a folder in memory, and what changed in it since it
 * was last saved.
 */
export type PersistentContext = PrivateReach & {
  context: BrowserContext
  /** The folder Chromium runs on as its profile, in memory. */
  dir: string
  /** The folder holding it, removed with the browser (scratch.ts). */
  scratchDir: string
  /** The owner's sites, as last read or saved. */
  sites: PersistentSite[]
  /**
   * Requests its pages made, pages opened and closed and calls on its
   * tabs, counted; and the count as of the last save. More since is a
   * change the archive does not have yet.
   */
  changes: number
  savedChanges: number
  /** When its archive was last saved (PERSISTENT_SAVE_INTERVAL_MS). */
  lastSavedAt: number
}

export type VaultBrowser = {
  vaultId: string
  browser: Browser
  /** The snapshot context, started from and saved to `browser_profile`. */
  context: BrowserContext
  /** The persistent profile, when the owner named sites and the machine has a memory folder. */
  persistent: PersistentContext | null
  /** Its time zone and languages, as it started (region.ts). */
  region: ResolvedRegion
  /**
   * The idle close came while the persistent profile had changes it has
   * not saved: the next request with the key saves it and closes the
   * browser (settleIdleBrowser), unless something happens first.
   */
  idleDue: boolean
  /** The snapshot context's: public addresses only. */
  proxy: BrowserProxy
  /** Every context's, and the one Chromium was started with. */
  proxies: Set<BrowserProxy>
  /** Chromium's own sandbox: off when the machine cannot give it one. */
  sandbox: boolean
  /** How it runs (launch.ts): what started, not what was wanted. */
  mode: BrowserMode
  /** The virtual display its windows are on (display.ts), in "virtual". */
  display: string | null
  /** Chromium's folder for what it keeps outside the profile (launch). */
  scratchDir: string
  /** Downloads, refused but while a download call waits (downloads.ts). */
  downloads: Downloads
  tabs: Map<string, Tab>
  /** The context of tabs at a private address, once one was opened. */
  privateContext: PrivateContext | null
  /** It is being made. */
  privateStarting: Promise<PrivateContext> | null
  /** The contexts of tabs that go out through an exit (exitKey). */
  exitContexts: Map<string, ExitContext>
  /**
   * The contexts web_fetch's pages open in, by whether their requests may
   * reach private addresses: made on the first, from none of the vault's
   * sign-ins, never saved, gone with the browser.
   */
  fetchContexts: Map<boolean, Promise<FetchContext>>
  /** Pages read for web_fetch, by their main frame. */
  solves: Map<string, Solve>
  /** Solves started, counting those still opening their page. */
  solving: number
  /**
   * Sites whose check a solve passed, until when (epoch ms): web_fetch reads
   * them through the browser first while it still holds the clearance.
   */
  clearances: Map<string, number>
  /** PCP's own public address, never opened. */
  publicUrl: string | null
  idleTimer: NodeJS.Timeout | null
  /** What holds the whole browser: the set of tabs changing. */
  lock: Lane
  /** Profile saves, one at a time (calls on two tabs may save at once). */
  saving: Promise<unknown>
  /** Saves under way or waiting their turn, and whether the last one failed. */
  saves: number
  saveFailed: boolean
  lastSavedAt: number
  lastSavedHash: string | null
  startedAt: number
}

type Runtime = {
  vaults: Map<string, VaultBrowser>
  starting: Map<string, Promise<VaultBrowser>>
  /** Vaults whose browser may not start: a restore is writing them. */
  held: Set<string>
  /** Replaces the address check; for tests that serve pages on loopback. */
  addressCheck: ((address: string, port: number) => boolean) | null
}

const RUNTIME = Symbol.for("pcp.browser")

function runtime(): Runtime {
  const holder = globalThis as unknown as { [RUNTIME]?: Runtime }

  holder[RUNTIME] ??= {
    vaults: new Map(),
    starting: new Map(),
    held: new Set(),
    addressCheck: null,
  }

  return holder[RUNTIME]
}

/** Lets loopback through the proxy (for tests that serve pages locally). */
export function setBrowserAddressCheck(
  check: ((address: string, port: number) => boolean) | null,
): void {
  runtime().addressCheck = check
}

export function runningBrowser(vaultId: string): VaultBrowser | null {
  return runtime().vaults.get(vaultId) ?? null
}

/** Whether a restore is writing the vault, and its browser may not run. */
export function browserHeld(vaultId: string): boolean {
  return runtime().held.has(vaultId)
}

/**
 * Runs what changes the set of tabs (opening or closing one, taking a
 * popup in, closing the browser) one at a time for the vault, for at most
 * BROWSER_LOCK_DEADLINE_MS. The calls on a tab wait in its own lane, not
 * here. `wait` bounds how long a call waits for it (queue.ts): an
 * assistant's tab to open leaves when its timeout runs out, and is refused
 * as busy rather than queued behind more than it would wait for.
 */
export function withVault<T>(
  vault: VaultBrowser,
  run: () => Promise<T>,
  wait: Pick<
    LaneOptions<T>,
    "giveUp" | "maxWaitMs" | "maxQueue" | "turnMs"
  > = {},
): Promise<T> {
  return inLane(vault.lock, run, {
    ...wait,
    deadlineMs: BROWSER_LOCK_DEADLINE_MS,
    onDeadline: async () => {
      throw new PcpError(
        "state",
        "The browser did not answer in time. Try again in a moment.",
      )
    },
  })
}

/**
 * Something happened: the idle close waits again, for as long as the
 * owner's setting says. When the wait is over, a tab held for a hand-over
 * the owner has not answered keeps the browser open (idle.ts).
 */
export function touch(vaultId: string): void {
  const vault = runningBrowser(vaultId)

  if (!vault) {
    return
  }

  vault.idleDue = false
  waitIdle(vault, {
    delayMs: () => resourceLimits().browserIdleMs,
    holdsOpen: () => handoverWaiting(vault.tabs.values()),
    close: () => {
      closeIfIdle(vaultId, vault)
    },
  })
}

/** The persistent profile changed since it was last saved. */
export function persistentUnsaved(vault: VaultBrowser): boolean {
  const persistent = vault.persistent
  return persistent !== null && persistent.changes > persistent.savedChanges
}

/**
 * The idle close, which has no key: it closes the browser, but not one
 * whose persistent profile has changes it has not saved, which would be
 * lost. That one waits for the next request with the key
 * (settleIdleBrowser). Says which it did.
 */
export function closeIfIdle(
  vaultId: string,
  vault: VaultBrowser | null = runningBrowser(vaultId),
): "closed" | "deferred" | "none" {
  if (!vault || runningBrowser(vaultId) !== vault) return "none"

  if (persistentUnsaved(vault)) {
    vault.idleDue = true
    return "deferred"
  }

  void closeBrowser(vaultId).catch((error) =>
    console.error("[browser] closing after idle failed", error),
  )
  return "closed"
}

/**
 * At a request that holds the vault's key (after() from /mcp and the
 * owner's pages): a browser the idle close left open for its unsaved
 * persistent profile, and nothing has happened in since, is saved and
 * closed now. Never a timer's.
 */
export async function settleIdleBrowser(ctx: VaultContext): Promise<void> {
  const vault = runningBrowser(ctx.vaultId)

  if (!vault?.idleDue || runtime().held.has(ctx.vaultId)) {
    return
  }

  await closeBrowser(ctx.vaultId, { ctx }).catch((error) =>
    console.error("[browser] closing after idle failed", error),
  )
}

function bareName(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase()
}

/** Decides one address for a context that may reach private ones, or not. */
function verdict(
  vault: VaultBrowser,
  address: string,
  port: number,
  privateAllowed: boolean,
): AddressVerdict {
  const test = runtime().addressCheck

  if (test) {
    return test(address, port) ? "ok" : "private"
  }

  const own = [...vault.proxies].map((proxy) => proxy.port)

  if (isOwnAddress(address, port, own)) {
    return "own"
  }

  return privateAllowed || isPublicAddress(address) ? "ok" : "private"
}

/** A proxy for one more of the browser's contexts, closed with the browser. */
async function contextProxy(
  vault: VaultBrowser,
  options: Omit<Parameters<typeof startBrowserProxy>[0], "admit">,
): Promise<BrowserProxy> {
  const proxy = await startBrowserProxy({
    ...options,
    admit: (site) => admitConnection(vault, site),
  })

  if (runningBrowser(vault.vaultId) !== vault) {
    await proxy.close()
    throw new PcpError("state", "The browser has closed. Try again.")
  }

  vault.proxies.add(proxy)
  return proxy
}

async function closeProxy(
  vault: VaultBrowser,
  proxy: BrowserProxy,
): Promise<void> {
  vault.proxies.delete(proxy)
  await proxy.close()
}

/** The options of a context that goes out through `proxy`. */
function optionsThrough(vault: VaultBrowser, proxy: BrowserProxy) {
  return proxiedContextOptions(
    vault.browser.version(),
    vault.mode,
    proxy.port,
    process.platform,
    vault.region.timeZone,
  )
}

/**
 * Chromium keeps its crash reporter's database in the user's config folder
 * (~/.config), and when it cannot make one there it can abort as it starts:
 * a system user with no home, as PCP's image runs as, has none. Each
 * browser gets a private folder for it under the system's temporary folder
 * instead (scratch.ts), with the file a download call waits for, removed
 * once the browser has closed, so nothing of it lands in the user's home
 * and a crash report does not outlive the browser. A folder a crashed PCP
 * left behind is removed by the cleanup.
 */
function removeScratch(dir: string): void {
  void removeScratchDir(dir)
}

/** Chromium's version by its executable, from a browser this process started. */
const VERSIONS = Symbol.for("pcp.browser.versions")

function knownVersions(): Map<string, string> {
  const holder = globalThis as unknown as { [VERSIONS]?: Map<string, string> }
  holder[VERSIONS] ??= new Map()
  return holder[VERSIONS]
}

/**
 * Chromium's version before the persistent profile's start, which takes
 * its context's options (a headless user agent names the version) with
 * Chromium itself: from an earlier start, else from a browser started and
 * closed for it, without a page.
 */
async function chromiumVersion(
  executablePath: string,
  sandbox: boolean,
  scratchDir: string,
): Promise<string> {
  const known = knownVersions().get(executablePath)
  if (known) return known

  const { chromium } = await import("patchright-core")
  const probe = await chromium.launch({
    ...launchOptions({
      mode: "headless",
      executablePath,
      sandbox,
      scratchDir,
      display: null,
    }),
    timeout: 30_000,
  })
  const version = probe.version()
  await probe.close().catch(() => {})
  knownVersions().set(executablePath, version)
  return version
}

/** Chromium as it started: with the persistent profile's context, if it has one. */
type Launched = { browser: Browser; persistent: BrowserContext | null }

async function launch(
  mode: BrowserMode,
  executablePath: string,
  proxyPort: number,
  sandbox: boolean,
  scratchDir: string,
  display: VirtualDisplay | null,
  renderer: Renderer,
  region: ResolvedRegion,
  persistentDir: string | null,
): Promise<Launched> {
  const { chromium } = await import("patchright-core")
  const options = {
    ...launchOptions({
      mode,
      executablePath,
      sandbox,
      scratchDir,
      display,
      renderer,
      languages: region.languages,
      lang: region.lang,
    }),
    proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: "<-loopback>" },
    timeout: 30_000,
  }

  if (!persistentDir) {
    const browser = await chromium.launch(options)
    knownVersions().set(executablePath, browser.version())
    return { browser, persistent: null }
  }

  // The same switches, proxy and context options as every other context,
  // on the profile's folder. Chromium opens one blank page in it, which
  // stays, never a tab: with no window left, Chromium would quit.
  const version =
    mode === "headless"
      ? await chromiumVersion(executablePath, sandbox, scratchDir)
      : "0"
  const persistent = await chromium.launchPersistentContext(persistentDir, {
    ...options,
    ...contextOptions(version, mode, process.platform, region.timeZone),
  })
  const browser = persistent.browser()

  if (!browser) {
    await persistent.close().catch(() => {})
    throw new Error("Chromium started without a browser to make contexts in")
  }

  knownVersions().set(executablePath, browser.version())
  return { browser, persistent }
}

/**
 * Chromium started in the first of `modes` that starts, with its own
 * sandbox where the machine gives one.
 */
async function launchFirst(
  modes: BrowserMode[],
  executable: string,
  proxyPort: number,
  scratchDir: string,
  display: VirtualDisplay | null,
  renderer: Renderer,
  region: ResolvedRegion,
  persistentDir: string | null,
): Promise<Launched & { mode: BrowserMode; sandbox: boolean }> {
  let failure: unknown = new Error("No mode to start Chromium in.")

  for (const [index, mode] of modes.entries()) {
    const attempt = (sandbox: boolean) =>
      launch(
        mode,
        executable,
        proxyPort,
        sandbox,
        scratchDir,
        display,
        renderer,
        region,
        persistentDir,
      )
    const sandbox = sandboxSetting() !== "off"

    try {
      try {
        return { ...(await attempt(sandbox)), mode, sandbox }
      } catch (error) {
        // An unprivileged container, or root, has no sandbox to give.
        if (!sandbox || sandboxSetting() === "on") throw error
        return { ...(await attempt(false)), mode, sandbox: false }
      }
    } catch (error) {
      failure = error

      if (index < modes.length - 1) {
        console.error(
          `[browser] Chromium did not start in its ${mode} mode; it starts ${modes[index + 1]} instead`,
          error,
        )
      }
    }
  }

  throw failure
}

function sandboxSetting(): "on" | "off" | "auto" {
  const value = process.env.PCP_BROWSER_SANDBOX?.toLowerCase()
  return value === "on" || value === "off" ? value : "auto"
}

/**
 * The vault's browser, started if it is not running: Chromium found,
 * the proxy up, the saved profile opened with the request's key.
 */
export async function ensureBrowser(
  ctx: VaultContext,
  { publicUrl }: { publicUrl?: string } = {},
): Promise<VaultBrowser> {
  requireFeature("browser")

  // The idle close follows the owner's setting as last saved.
  await loadResourceLimits()
  const state = runtime()

  if (state.held.has(ctx.vaultId)) {
    throw new PcpError(
      "state",
      "The vault is being restored from an export. Try again in a moment.",
    )
  }

  const running = state.vaults.get(ctx.vaultId)

  if (running) {
    if (publicUrl) running.publicUrl = publicUrl
    touch(ctx.vaultId)
    return running
  }

  let starting = state.starting.get(ctx.vaultId)

  if (!starting) {
    starting = start(ctx, publicUrl ?? null).finally(() =>
      state.starting.delete(ctx.vaultId),
    )
    state.starting.set(ctx.vaultId, starting)
  }

  const vault = await starting
  touch(ctx.vaultId)
  return vault
}

/** The persistent profile's folder before Chromium starts on it. */
type PreparedProfile = {
  scratchDir: string
  dir: string
  sites: PersistentSite[]
  cookies: ProfileArchive["cookies"]
  /** Chromium did not start on it: the browser runs without it. */
  failed: boolean
}

/**
 * The persistent profile's folder, made in memory and filled from its
 * archive with the request's key: null when the owner named no sites, or
 * the machine has no memory folder (persistent.ts memoryBase). An archive
 * that does not open (changed, another vault's) starts it empty.
 */
async function preparePersistent(
  ctx: VaultContext,
): Promise<PreparedProfile | null> {
  const sites = await readPersistentSites(ctx)
  if (sites.length === 0) return null

  const base = await memoryBase()
  if (!base) return null

  const scratchDir = await makeScratchDir("profile", base)
  const dir = path.join(scratchDir, "profile")

  try {
    const archive = await loadPersistentArchive(ctx)
    await writeProfile(dir, archive ?? { entries: [] })
    return {
      scratchDir,
      dir,
      sites,
      cookies: archive?.cookies ?? [],
      failed: false,
    }
  } catch (error) {
    removeScratch(scratchDir)
    console.error(
      "[browser] the persistent profile could not be unpacked; the browser starts without it",
      error,
    )
    return null
  }
}

/** What a start has opened so far, each as the way to take it back. */
type Undo = (() => unknown)[]

/**
 * Starts the vault's browser, or leaves nothing of it: until the browser is
 * the vault's, nothing else would close Chromium or its proxies, or remove
 * its folders (the persistent profile's is plaintext).
 */
async function start(
  ctx: VaultContext,
  publicUrl: string | null,
): Promise<VaultBrowser> {
  const undo: Undo = []

  try {
    return await startInto(undo, ctx, publicUrl)
  } catch (error) {
    // The newest first: Chromium closes before the folders it writes to go.
    for (const step of undo.reverse()) {
      try {
        await step()
      } catch {
        // The rest is taken back all the same.
      }
    }
    throw error
  }
}

async function startInto(
  undo: Undo,
  ctx: VaultContext,
  publicUrl: string | null,
): Promise<VaultBrowser> {
  const executable = await chromiumExecutable()

  if (!executable) {
    throw new PcpError(
      "state",
      "Chromium is not installed on the machine PCP runs on, so the browser cannot start. The owner can see how to add it on PCP's Browser page.",
    )
  }

  // The proxies decide with the vault's state, which exists only once the
  // browser does: until then they refuse everything.
  let vault: VaultBrowser | null = null
  const startProxy = (privateAllowed: () => boolean) =>
    startBrowserProxy({
      check: (address, port) =>
        vault ? verdict(vault, address, port, privateAllowed()) : "private",
      admit: (site) => (vault ? admitConnection(vault, site) : true),
    })
  // The one Chromium starts with, which its default context goes through:
  // the persistent profile's, when there is one.
  const launchProxy = await startProxy(
    () => vault?.persistent?.privateAllowed ?? false,
  )
  undo.push(() => launchProxy.close())

  const scratchDir = await makeScratchDir("chromium")
  undo.push(() => removeScratchDir(scratchDir))
  const wanted = wantedMode()
  const screen = wanted === "virtual" ? await acquireDisplay() : null
  undo.push(() => screen?.release())
  const display = screen?.display ?? null
  // The machine's GPU on the virtual display, when the container has one.
  const renderer: Renderer = display ? await displayRenderer() : "software"
  const region = resolveRegion(await readBrowserRegion(ctx))
  // The persistent profile's folder, in memory, filled from its archive.
  const profile = await preparePersistent(ctx)
  if (profile) undo.push(() => removeScratchDir(profile.scratchDir))
  const modes = modesToTry(
    // A virtual display that did not start leaves the browser headless.
    wanted === "virtual" && !display ? "headless" : wanted,
  )
  let launched: Awaited<ReturnType<typeof launchFirst>>

  try {
    try {
      launched = await launchFirst(
        modes,
        executable,
        launchProxy.port,
        scratchDir,
        display,
        renderer,
        region,
        profile?.dir ?? null,
      )
    } catch (error) {
      if (!profile) throw error
      // A profile Chromium will not start on leaves the browser without
      // it, rather than without a browser; its archive stays as it was.
      console.error(
        "[browser] Chromium did not start with the persistent profile; it starts without it",
        error,
      )
      removeScratch(profile.scratchDir)
      profile.failed = true
      launched = await launchFirst(
        modes,
        executable,
        launchProxy.port,
        scratchDir,
        display,
        renderer,
        region,
        null,
      )
    }
  } catch (error) {
    console.error("[browser] Chromium did not start", error)
    throw new PcpError(
      "state",
      "Chromium did not start on the machine PCP runs on. The owner can see why in PCP's log.",
    )
  }

  const { browser, mode, sandbox } = launched
  undo.push(() => browser.close())
  const persistentContext =
    profile && !profile.failed ? launched.persistent : null

  // The display is given back however the browser ends, and the persistent
  // profile's folder goes with it.
  browser.on("disconnected", () => {
    screen?.release()
    if (profile) removeScratch(profile.scratchDir)
  })

  const proxy = await startProxy(() => false)
  undo.push(() => proxy.close())
  await startGate(browser, () => vault)
  const downloads = await openDownloads(
    browser,
    path.join(scratchDir, "downloads"),
    (frameId, name) => {
      // The tab's, or the tab whose window offered it.
      const tab = vault
        ? (tabOfFrame(vault, frameId) ?? findPopup(vault, frameId)?.parent)
        : undefined
      if (tab) tab.offeredFile = name
    },
    {
      // Its address only once the gate let it through (startGate), or
      // as it shows it (moved): never one it was refused.
      opened: (targetId, openerId) => {
        if (vault) notePopup(vault, targetId, openerId)
      },
      moved: (targetId, url) => {
        const note = vault && findPopup(vault, targetId)?.note
        if (note && isShownUrl(url)) note.url = url
      },
      gone: (targetId) => {
        const note = vault && findPopup(vault, targetId)?.note
        if (note) note.ended ??= { by: "itself" }
      },
    },
  )

  const baseOptions = proxiedContextOptions(
    browser.version(),
    mode,
    proxy.port,
    process.platform,
    region.timeZone,
  )
  const context = await newContextFromProfile(
    await loadProfile(ctx),
    (storageState) =>
      newBrowserContext(browser, mode, { ...baseOptions, storageState }),
  )
  let persistent: PersistentContext | null = null

  if (profile && persistentContext) {
    if (mode === "window") {
      await rememberDefaultContext(browser, persistentContext)
    }

    // The cookie jar as it was saved, newer than Chromium's database.
    await restoreCookies(persistentContext, profile.cookies).catch((error) =>
      console.error(
        "[browser] the persistent profile's cookies could not be restored",
        error,
      ),
    )
    persistent = {
      context: persistentContext,
      dir: profile.dir,
      scratchDir: profile.scratchDir,
      sites: profile.sites,
      changes: 0,
      savedChanges: 0,
      lastSavedAt: 0,
      proxy: launchProxy,
      privateAllowed: false,
    }
  }

  vault = {
    vaultId: ctx.vaultId,
    browser,
    context,
    persistent,
    region,
    idleDue: false,
    proxy,
    proxies: new Set([launchProxy, proxy]),
    sandbox,
    mode,
    display: display?.display ?? null,
    scratchDir,
    downloads,
    tabs: new Map(),
    privateContext: null,
    privateStarting: null,
    exitContexts: new Map(),
    fetchContexts: new Map(),
    solves: new Map(),
    solving: 0,
    clearances: new Map(),
    publicUrl,
    idleTimer: null,
    lock: newLane(),
    saving: Promise.resolve(),
    saves: 0,
    saveFailed: false,
    lastSavedAt: Date.now(),
    lastSavedHash: null,
    startedAt: Date.now(),
  }

  const self = vault
  const onPage = (page: Page) => adoptPage(self, page)
  context.on("page", onPage)

  if (persistent) {
    const changed = () => {
      persistent.changes++
    }
    persistent.context.on("page", (page) => {
      changed()
      page.on("close", changed)
      onPage(page)
    })
    persistent.context.on("requestfinished", changed)
    persistent.context.on("requestfailed", changed)
  }
  browser.on("disconnected", () => {
    if (runtime().vaults.get(self.vaultId) === self) {
      void forget(self)
    }
    removeScratch(self.scratchDir)
  })

  runtime().vaults.set(ctx.vaultId, vault)
  return vault
}

/**
 * A page the browser opened itself (a popup, target=_blank): a tab of the
 * one that opened it, if there is room. Until then the gate decides its
 * pages by that tab (judge), so it has loaded nothing else.
 */
function adoptPage(vault: VaultBrowser, page: Page): void {
  if ([...vault.tabs.values()].some((tab) => tab.page === page)) return
  void withVault(vault, () => adoptPopup(vault, page)).catch(() =>
    closePopupPage(vault, page, "it could not be made a tab"),
  )
}

/** The browser is gone, and its tabs with it: their hand-overs close. */
function forget(vault: VaultBrowser): Promise<void> {
  const tabs = [...vault.tabs.values()]

  if (vault.idleTimer) clearTimeout(vault.idleTimer)
  runtime().vaults.delete(vault.vaultId)
  vault.tabs.clear()
  vault.solves.clear()
  for (const proxy of vault.proxies) void proxy.close()
  vault.exitContexts.clear()
  return closeHandovers(vault.vaultId, tabs)
}

/**
 * Closes the vault's browser. With the key (`ctx`), the profile is saved
 * first; the idle close has none.
 */
export async function closeBrowser(
  vaultId: string,
  { ctx }: { ctx?: VaultContext } = {},
): Promise<void> {
  const vault = runningBrowser(vaultId)

  if (!vault) {
    return
  }

  const close = async () => {
    if (runningBrowser(vaultId) !== vault) return

    if (ctx) {
      await saveVaultProfile(ctx, vault, { force: true }).catch((error) =>
        console.error("[browser] saving the profile failed", error),
      )
    }

    const closed = forget(vault)
    await vault.browser.close().catch(() => {})
    // The persistent profile's folder goes with the browser, before this
    // answers (the browser's own end removes it too, after a crash).
    if (vault.persistent) await removeScratchDir(vault.persistent.scratchDir)
    await closed
  }

  // A lock that does not come in time still closes the browser.
  await withVault(vault, close).catch(close)
}

/**
 * Runs `write` with the vault's browser closed, and none started until it
 * is done: for a write that replaces the vault's rows, the profile's too. A
 * call in flight finishes first, a browser still starting is waited for,
 * and the profile is saved with the key (so a write that fails loses
 * nothing). Nothing of the old browser can save over what `write` leaves.
 */
export async function withBrowserClosed<T>(
  ctx: VaultContext,
  write: () => Promise<T>,
): Promise<T> {
  const state = runtime()

  if (state.held.has(ctx.vaultId)) {
    throw new PcpError("state", "The vault is already being restored.")
  }

  state.held.add(ctx.vaultId)

  try {
    await state.starting.get(ctx.vaultId)?.catch(() => {})
    const vault = runningBrowser(ctx.vaultId)

    if (vault) {
      // The calls in flight on each tab finish (or pass their deadline);
      // any later one is refused while the vault is held.
      await Promise.all([...vault.tabs.values()].map((tab) => tab.lane.tail))
      await closeBrowser(ctx.vaultId, { ctx })
    }

    return await write()
  } finally {
    state.held.delete(ctx.vaultId)
  }
}

/** Every vault's browser, at shutdown or between tests. */
export async function closeAllBrowsers(): Promise<void> {
  for (const vaultId of [...runtime().vaults.keys()]) {
    await closeBrowser(vaultId)
  }
}

/**
 * Saves the profile, at most every PROFILE_SAVE_INTERVAL_MS unless forced,
 * one save at a time. A browser that has closed saves nothing: a call that
 * finished after it (one past its deadline) cannot write over what a
 * restore wrote since.
 */
export function saveVaultProfile(
  ctx: VaultContext,
  vault: VaultBrowser,
  {
    force = false,
    within = PROFILE_SAVE_INTERVAL_MS,
    waitMs,
  }: {
    force?: boolean
    within?: number
    /**
     * Stop waiting for the save after this long: it goes on by itself, and
     * what asked for it carries on (a turn at a site, the owner's Done).
     */
    waitMs?: number
  } = {},
): Promise<void> {
  const save = async () => {
    if (runningBrowser(vault.vaultId) !== vault) {
      return
    }

    if (!force && Date.now() - vault.lastSavedAt < within) {
      return
    }

    vault.lastSavedAt = Date.now()
    // A read that never answers must not hold every save behind it.
    vault.lastSavedHash = await bounded(
      saveProfile(ctx, vault.privateContext?.signIns ?? vault.context, {
        unless: vault.lastSavedHash,
      }),
      PROFILE_SAVE_TIMEOUT_MS,
      "saving the sign-ins",
    )
    await bounded(
      savePersistent(ctx, vault, { force }),
      PROFILE_SAVE_TIMEOUT_MS,
      "saving the persistent profile",
    )
    // The interval runs from when a save ended, not from when it began.
    vault.lastSavedAt = Date.now()
    vault.saveFailed = false
  }
  vault.saves++
  const saved = vault.saving.then(save, save).then(
    () => {
      vault.saves--
    },
    (error) => {
      vault.saves--
      vault.saveFailed = true
      throw error
    },
  )
  vault.saving = saved.catch(() => {})

  if (waitMs === undefined) {
    return saved
  }

  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    saved,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs)
      timer.unref()
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Saves the persistent profile's archive (#205), with the request's key:
 * when it changed since the last save, or always when forced (a close
 * with the key, the owner's page, a hand-over's end). One over the limit
 * is not saved: the last one stays, marked, and the Browser page says so.
 */
async function savePersistent(
  ctx: VaultContext,
  vault: VaultBrowser,
  { force }: { force: boolean },
): Promise<void> {
  const persistent = vault.persistent

  if (
    !persistent ||
    (!force &&
      (!persistentUnsaved(vault) ||
        Date.now() - persistent.lastSavedAt < PERSISTENT_SAVE_INTERVAL_MS))
  ) {
    return
  }

  persistent.lastSavedAt = Date.now()

  // What changes while it is read is for the next save.
  const as = persistent.changes
  const read = await readRunningProfile(
    vault.browser,
    persistent.context,
    persistent.dir,
  )

  if (read.kind === "over_limit") {
    console.error(
      `[browser] the persistent profile was not saved: ${read.message}`,
    )
    await markPersistentOverLimit(ctx)
    return
  }

  // Closed while it was read: a restore may have written since.
  if (runningBrowser(vault.vaultId) !== vault) {
    return
  }

  await storePersistentArchive(ctx, read.archive)
  persistent.savedChanges = Math.max(persistent.savedChanges, as)
}

function newTabId(): string {
  return randomBytes(6).toString("base64url")
}

/**
 * Opens each context's proxy to private addresses while every tab in the
 * context may reach them, and closes it (with the connections it has there)
 * once one may not. The snapshot context's is never open to them.
 */
export function recomputePrivate(vault: VaultBrowser): void {
  const tabs = [...vault.tabs.values()]
  const follow = (
    reach: PrivateReach | null,
    inIt: (tab: Tab) => boolean,
  ): void => {
    if (!reach) return
    const mine = tabs.filter(inIt)
    const allowed = mine.length > 0 && mine.every((tab) => tab.privateAllowed)
    const closes = reach.privateAllowed && !allowed
    reach.privateAllowed = allowed
    if (closes) reach.proxy.closePrivate()
  }

  follow(vault.persistent, (tab) => tab.persistent)
  follow(vault.privateContext, (tab) => tab.private && !tab.exit)

  for (const entry of vault.exitContexts.values()) {
    if (entry.private) follow(entry, (tab) => inExitContext(entry, tab))
  }
}

/**
 * Why the tab's proxy refused a host since a time, if it did. An exit's
 * refusals are its own side's, and not told apart.
 */
export function refusalFor(
  vault: VaultBrowser,
  tab: Tab,
  host: string,
  since: number,
): ReturnType<BrowserProxy["refusal"]> {
  if (tab.exit) return null
  const reach = tab.persistent
    ? vault.persistent
    : tab.private
      ? vault.privateContext
      : null
  return (reach?.proxy ?? vault.proxy).refusal(host, since)
}

/** The private context, made on the first tab that needs it. */
function privateContextFor(vault: VaultBrowser): Promise<PrivateContext> {
  vault.privateStarting ??= (async () => {
    let made: PrivateContext | null = null
    const proxy = await contextProxy(vault, {
      check: (address, port) =>
        verdict(vault, address, port, made?.privateAllowed ?? false),
    })

    try {
      const state = await vault.context.storageState({ indexedDB: true })
      const context = await newContextFromProfile(state, (storageState) =>
        newBrowserContext(vault.browser, vault.mode, {
          ...optionsThrough(vault, proxy),
          storageState,
        }),
      )
      const signIns = await shareSignIns(vault.context, context)
      context.on("page", (page) => adoptPage(vault, page))
      made = { context, proxy, signIns, privateAllowed: false }
      vault.privateContext = made
      return made
    } catch (error) {
      await closeProxy(vault, proxy)
      throw error
    }
  })().catch((error) => {
    vault.privateStarting = null
    throw error
  })

  return vault.privateStarting
}

/** An exit's contexts are kept by the exit and what their tabs may reach. */
function exitKey(exitId: string, isPrivate: boolean): string {
  return `${exitId}:${isPrivate ? "private" : "public"}`
}

function inExitContext(entry: ExitContext, tab: Tab): boolean {
  return tab.exit?.id === entry.exit.id && tab.private === entry.private
}

/**
 * The context for tabs that go out through `exit`, made with its proxy on
 * the first such tab. Its dialer is the newest one a call handed in.
 */
async function exitContextFor(
  vault: VaultBrowser,
  exit: TabExit & { dialer: ExitDialer },
  isPrivate: boolean,
): Promise<BrowserContext> {
  const key = exitKey(exit.id, isPrivate)
  const existing = vault.exitContexts.get(key)

  if (existing) {
    existing.dialer = exit.dialer
    existing.exit = { id: exit.id, name: exit.name, label: exit.label }
    return existing.context
  }

  let entry: ExitContext | null = null
  const proxy = await contextProxy(vault, {
    check: () => "private",
    connect: async (host, port) => {
      if (!entry) throw new Error("closed")
      const allowPrivate = entry.privateAllowed
      const socket = await entry.dialer.dial(host, port, { allowPrivate })

      // Closed to private addresses while it was dialled.
      if (allowPrivate && !entry.privateAllowed) {
        socket.destroy()
        throw new Error("closed")
      }

      return socket
    },
  })
  const context = newBrowserContext(
    vault.browser,
    vault.mode,
    optionsThrough(vault, proxy),
  ).then((made) => {
    // A popup of one of its tabs is a tab of the same exit (adoptPopup).
    made.on("page", (page) => adoptPage(vault, page))
    return made
  })

  entry = {
    exit: { id: exit.id, name: exit.name, label: exit.label },
    context,
    proxy,
    dialer: exit.dialer,
    private: isPrivate,
    privateAllowed: false,
  }
  vault.exitContexts.set(key, entry)

  try {
    return await context
  } catch (error) {
    vault.exitContexts.delete(key)
    await closeProxy(vault, proxy)
    throw error
  }
}

/** Renews the dialer of a tab's exit: a call on the tab opened it again. */
export function renewExit(
  vault: VaultBrowser,
  exitId: string,
  dialer: ExitDialer,
): void {
  for (const entry of vault.exitContexts.values()) {
    if (entry.exit.id === exitId) entry.dialer = dialer
  }
}

/** The context a tab's pages are in. */
async function tabContext(
  vault: VaultBrowser,
  tab: Pick<Tab, "exit"> & Placement,
): Promise<BrowserContext> {
  if (!tab.exit) {
    if (!tab.persistent) {
      const made = tab.private
        ? await privateContextFor(vault)
        : vault.privateContext

      // What signed in in the one is signed in in the other.
      await made?.signIns
        .shareCookies()
        .catch((error) =>
          console.error("[browser] sharing the sign-ins failed", error),
        )
      return tab.private && made ? made.context : vault.context
    }

    if (vault.persistent) return vault.persistent.context
    throw new PcpError(
      "state",
      "The persistent profile is closed. Open a new tab.",
    )
  }

  const entry = vault.exitContexts.get(exitKey(tab.exit.id, tab.private))

  if (!entry) {
    throw new PcpError("state", "The tab's exit is closed. Open a new tab.")
  }

  return entry.context
}

/** Closes an exit's context once none of its tabs is left. */
function closeUnusedExits(vault: VaultBrowser): void {
  for (const [key, entry] of vault.exitContexts) {
    if ([...vault.tabs.values()].some((tab) => inExitContext(entry, tab))) {
      continue
    }

    vault.exitContexts.delete(key)
    void entry.context
      .then((context) => context.close())
      .catch(() => {})
      .finally(() => void closeProxy(vault, entry.proxy))
  }
}

/** Whether the gate lets a tab's main frame open a site. */
export function mayOpen(vault: VaultBrowser, tab: Tab, url: string): boolean {
  let parsed: URL

  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true
  }

  if (isPcpSite(parsed, vault.publicUrl ?? undefined)) {
    return false
  }

  const host = siteKey(parsed)

  // A script running in the tab keeps it, and its popups, at its own site.
  if (tab.script && host !== tab.script.site) {
    return false
  }

  if (tab.control === "owner" || tab.rules === null) {
    return true
  }

  return (
    tab.allowedHosts.has(host) ||
    resolveFetchAccess(tab.rules, host, "GET").access === "allowed"
  )
}

/**
 * Whether the proxies let a new connection to a host go: at once, unless a
 * tab runs a script and the host is not that tab's site; then once every
 * such script is done, unless one of them reached for the host (a
 * WebSocket the tab's request interception does not see).
 */
export function admitConnection(
  vault: VaultBrowser,
  site: string,
): boolean | Promise<boolean> {
  const running = [...vault.tabs.values()].flatMap((tab) =>
    tab.script ? [tab.script] : [],
  )

  if (running.every((run) => run.reaches(site))) {
    return true
  }

  const refused = () => running.some((run) => run.refused.has(site))

  if (refused()) {
    return false
  }

  return new Promise<boolean>((resolve) => {
    const check = () => {
      if (refused()) resolve(false)
    }

    for (const run of running) run.listeners.add(check)
    void Promise.all(running.map((run) => run.done)).then(() => {
      for (const run of running) run.listeners.delete(check)
      resolve(!refused())
    })
  })
}

/** What the gate is handed: a request, paused before it is sent. */
type PausedDocument = {
  requestId: string
  frameId?: string
  resourceType?: string
  request: { url: string; headers?: Record<string, string> }
}

/**
 * Whether a request is a service worker's script being fetched, which a
 * browser marks with "Service-Worker: script" (the header's name is any
 * case here: the protocol hands headers over as sent).
 */
export function isServiceWorkerScript(
  headers: Record<string, string> | undefined,
): boolean {
  return Object.entries(headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "service-worker" &&
      value.trim().toLowerCase() === "script",
  )
}

/** Whether a request goes out, and a popup to close once it is answered. */
type Verdict = { allow: boolean; close?: string }

/** The tab whose main frame this is (a page's main frame is its target). */
function tabOfFrame(vault: VaultBrowser, frameId: string): Tab | undefined {
  return [...vault.tabs.values()].find((tab) => tab.mainFrameId === frameId)
}

/** An address worth naming for a window: not blank. */
function isShownUrl(url: string): boolean {
  return url !== "" && url !== "about:blank"
}

/** A window's note, and the tab whose page opened it. */
export function findPopup(
  vault: VaultBrowser,
  targetId: string,
): { note: PopupNote; parent: Tab } | undefined {
  for (const parent of vault.tabs.values()) {
    const note = parent.popups.find((popup) => popup.targetId === targetId)
    if (note) return { note, parent }
  }

  return undefined
}

/**
 * The note for a window `openerId` opened, made the first time it is
 * heard of: on the tab whose page that is, or, for a window a window
 * opened that is no tab (yet), on that window's tab. None for a page no
 * tab of the vault's opened (one PCP opened itself has no opener).
 */
function notePopup(
  vault: VaultBrowser,
  targetId: string,
  openerId: string,
): PopupNote | undefined {
  const known = findPopup(vault, targetId)?.note

  if (known) {
    return known
  }

  const parent =
    tabOfFrame(vault, openerId) ?? findPopup(vault, openerId)?.parent

  if (!parent || targetId === parent.mainFrameId) {
    return undefined
  }

  // A page that opens window after window keeps only the newest notes.
  if (parent.popups.length >= MAX_WINDOW_NOTES) parent.popups.shift()

  const note: PopupNote = {
    targetId,
    url: "",
    tabId: null,
    openedAt: Date.now(),
    ended: null,
  }
  parent.popups.push(note)
  return note
}

/** A page's target id, as DevTools names it; null once it is gone. */
async function targetIdOf(page: Page): Promise<string | null> {
  const session = await page
    .context()
    .newCDPSession(page)
    .catch(() => null)

  if (!session) {
    return null
  }

  try {
    const { targetInfo } = await session.send("Target.getTargetInfo")
    return targetInfo.targetId
  } catch {
    return null
  } finally {
    await session.detach().catch(() => {})
  }
}

/** Closes a window PCP will not keep, saying why in its opener's answer. */
async function closePopupPage(
  vault: VaultBrowser,
  page: Page,
  why: string,
): Promise<void> {
  const targetId = await targetIdOf(page)
  const note = targetId ? findPopup(vault, targetId)?.note : undefined
  if (note) note.ended ??= { by: "pcp", why }
  await page.close().catch(() => {})
}

function noteBlocked(tab: Tab, url: string): void {
  try {
    tab.lastBlocked = siteKey(new URL(url))
  } catch {
    tab.lastBlocked = null
  }
}

async function judge(
  vault: VaultBrowser,
  gate: CDPSession,
  event: PausedDocument,
): Promise<Verdict> {
  const url = event.request.url

  if (!event.frameId) {
    return { allow: false }
  }

  const tab = tabOfFrame(vault, event.frameId)

  if (tab) {
    if (mayOpen(vault, tab, url)) {
      return { allow: true }
    }

    noteBlocked(tab, url)
    return { allow: false }
  }

  const solve = vault.solves.get(event.frameId)

  if (solve) {
    if (solveMayOpen(vault, solve, url)) {
      return { allow: true }
    }

    solve.refused = url
    return { allow: false }
  }

  // Not a tab's main frame. A frame inside a page has no target of its own
  // yet, or one of type "iframe", and is not gated per site (the proxy
  // still checks its addresses). Any other page is one PCP has not made a
  // tab of yet: a popup Playwright has not reported, which opens what its
  // opener's tab may open and is refused anything else.
  const info = await gate
    .send("Target.getTargetInfo", { targetId: event.frameId })
    .then(({ targetInfo }) => targetInfo)
    .catch(() => null)

  if (!info || info.type === "iframe") {
    return { allow: true }
  }

  const note = info.openerId
    ? notePopup(vault, info.targetId, info.openerId)
    : undefined
  // The tab whose page opened it, or, for a window a window opened that is
  // no tab yet, that window's tab.
  const parent = info.openerId
    ? (tabOfFrame(vault, info.openerId) ??
      findPopup(vault, info.openerId)?.parent)
    : undefined
  const allowed = parent !== undefined && mayOpen(vault, parent, url)

  if (allowed && vault.tabs.size < MAX_TABS) {
    return { allow: true }
  }

  if (note && !allowed) {
    // Named in the next answer about the tab whose page opened it.
    let host = "another site"

    try {
      host = siteKey(new URL(url))
    } catch {
      // Only an address with a host reaches the gate.
    }

    note.ended ??= { by: "gate", host }
  } else if (note && allowed) {
    note.ended ??= {
      by: "pcp",
      why: `the browser has ${MAX_TABS} tabs open, as many as it keeps`,
    }
  } else if (parent && !allowed) {
    noteBlocked(parent, url)
  }

  // A popup is a window of its own, so it is closed rather than left blank;
  // anything else (a page being prerendered) only loads nothing.
  return { allow: false, close: info.openerId ? info.targetId : undefined }
}

/**
 * The gate: every document a page's main frame is about to load, redirects
 * included, paused before a byte is sent. It is the browser's, not a tab's,
 * and on before the first page exists, so it holds for a popup from its
 * very first request, before Playwright has reported the popup to PCP.
 * Until the vault's state exists it refuses everything, as the proxy does.
 *
 * It also sees the requests of type Other, only to refuse a service
 * worker's script (isServiceWorkerScript): the registration then fails as
 * it does where the network refuses, and nothing in the page is changed.
 * Every other such request goes on at once, ahead of the verdicts.
 */
async function startGate(
  browser: Browser,
  current: () => VaultBrowser | null,
): Promise<void> {
  const gate = await browser.newBrowserCDPSession()

  gate.on("Fetch.requestPaused", (event) => {
    // The answer to a document the gate held for a download call
    // (downloads.ts wantsDocument): a file it shows, or let go on.
    if (
      event.responseStatusCode !== undefined ||
      event.responseErrorReason !== undefined
    ) {
      const vault = current()
      void (
        vault
          ? takeDocument(vault.downloads, gate, event)
          : Promise.resolve(false)
      )
        .catch(() => false)
        .then((answered) =>
          answered
            ? undefined
            : gate.send("Fetch.continueRequest", {
                requestId: event.requestId,
              }),
        )
        .catch(() => {})
      return
    }

    if (event.resourceType !== "Document") {
      void (
        isServiceWorkerScript(event.request.headers)
          ? gate.send("Fetch.failRequest", {
              requestId: event.requestId,
              errorReason: "BlockedByClient",
            })
          : gate.send("Fetch.continueRequest", { requestId: event.requestId })
      ).catch(() => {})
      return
    }

    const vault = current()

    void (vault ? judge(vault, gate, event) : Promise.resolve({ allow: false }))
      .catch((): Verdict => ({ allow: false }))
      .then(async (verdict: Verdict) => {
        // A window's address, once the gate let it through: an address it
        // refused is named by its site only (judge).
        if (verdict.allow && vault && event.frameId) {
          const note = findPopup(vault, event.frameId)?.note
          if (note) note.url = event.request.url
        }

        // While a download call waits, the answer to its tab's (or a
        // popup's) page is held, in case it is a file shown.
        const hold =
          verdict.allow &&
          vault !== null &&
          event.frameId !== undefined &&
          (await wantsDocument(
            vault.downloads,
            event.frameId,
            event.request.url,
          ).catch(() => false))
        // A navigation answered 204 does not navigate: the tab stays on the
        // page it was on, rather than showing an error page.
        await (
          verdict.allow
            ? gate.send("Fetch.continueRequest", {
                requestId: event.requestId,
                ...(hold ? { interceptResponse: true } : {}),
              })
            : gate.send("Fetch.fulfillRequest", {
                requestId: event.requestId,
                responseCode: 204,
                responseHeaders: [],
              })
        ).catch(() => {})

        if (verdict.close) {
          await gate
            .send("Target.closeTarget", { targetId: verdict.close })
            .catch(() => {})
        }
      })
  })
  await gate.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
      { urlPattern: "*", resourceType: "Other", requestStage: "Request" },
    ],
  })
}

/** What PCP holds of a page: its DevTools session and main frame. */
async function pageParts(
  vault: VaultBrowser,
  page: Page,
): Promise<Pick<Tab, "page" | "cdp" | "mainFrameId" | "documents" | "traces">> {
  // Every wait on the page ends: none of Playwright's has no timeout.
  page.setDefaultTimeout(ACTION_TIMEOUT_MS)
  page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
  const documents = watchDocuments(page)
  // The page's own context: the vault's, or an exit's.
  const cdp = await page.context().newCDPSession(page)
  const { frameTree } = await cdp.send("Page.getFrameTree")

  // Every tab and popup, before PCP lets it load anything.
  if (vault.mode === "window") await keepOffScreen(cdp)

  return {
    page,
    cdp,
    mainFrameId: frameTree.frame.id,
    documents,
    traces: newTraces(),
  }
}

/**
 * Gives a tab a new page in place of the one it has, which the caller
 * closes. The secrets PCP typed into the tab go along (held.ts).
 */
async function replacePage(
  vault: VaultBrowser,
  tab: Tab,
  page: Page,
): Promise<void> {
  const parts = await pageParts(vault, page)
  carrySecrets(tab.page, page)
  Object.assign(tab, parts, { dialog: null })
  await listen(vault, tab, page)
}

/** What a tab listens for on its page, for as long as it is the tab's. */
async function listen(
  vault: VaultBrowser,
  tab: Tab,
  page: Page,
): Promise<void> {
  const mine = () => tab.page === page

  // A page's file chooser never opens a window on the machine: a file
  // reaches a page only through upload_file.
  page.on("filechooser", () => {})
  await watchDownloads(vault.downloads, tab.cdp).catch(() => {})
  tab.favicon = null
  await watchFavicon(tab.cdp, {
    mainFrame: () => tab.mainFrameId,
    mine,
    set: (favicon) => {
      tab.favicon = favicon
    },
  }).catch(() => {})
  // After the icon's: its own Network.enable makes room for bodies.
  await watchLogs(tab, page, mine).catch(() => {})

  page.on("dialog", (dialog) => {
    if (!mine()) {
      dialog.dismiss().catch(() => {})
      return
    }

    tab.dialog = dialog
    setTimeout(() => {
      if (tab.dialog === dialog) {
        tab.dialog = null
        dialog.dismiss().catch(() => {})
      }
    }, DIALOG_DISMISS_MS).unref()
  })
  // For a field report: where the tab went and when (trail.ts).
  page.on("framenavigated", (frame) => {
    if (mine() && frame === page.mainFrame()) {
      noteTrail(tab, "navigated", frame.url())
    }
  })
  // Reopened on the next call (reopenTab).
  page.on("crash", () => {
    if (mine()) tab.unresponsive = true
  })
  page.on("close", () => {
    // A page closed as its tab is reopened is no longer the tab's.
    if (!mine()) return
    // Closed by the page itself (closeTab and the browser's close take the
    // tab out first, and close its hand-overs themselves).
    const listed = vault.tabs.get(tab.id) === tab
    vault.tabs.delete(tab.id)
    recomputePrivate(vault)
    closeUnusedExits(vault)
    if (listed) void closeHandovers(vault.vaultId, [tab])
  })
}

async function attach(
  vault: VaultBrowser,
  page: Page,
  meta: Pick<Tab, "openedBy" | "tokenId" | "rules" | "privateAllowed"> & {
    allowedHosts?: Iterable<string>
    exit?: TabExit | null
    persistent?: boolean
    private?: boolean
    run?: TabRun | null
  },
): Promise<Tab> {
  const now = Date.now()
  const tab: Tab = {
    id: newTabId(),
    ...(await pageParts(vault, page)),
    openedBy: meta.openedBy,
    tokenId: meta.tokenId,
    rules: meta.rules,
    privateAllowed: meta.privateAllowed,
    exit: meta.exit ?? null,
    persistent: meta.persistent ?? false,
    private: meta.private ?? false,
    allowedHosts: new Set(meta.allowedHosts ?? []),
    control: "assistant",
    handoverSince: null,
    handoverRequests: new Set(),
    lastBlocked: null,
    favicon: null,
    lastTitle: null,
    dialog: null,
    offeredFile: null,
    lane: newLane(),
    running: null,
    openedIn: meta.run ?? null,
    run: meta.run ?? null,
    unresponsive: false,
    reopening: null,
    popups: [],
    script: null,
    createdAt: now,
    lastUsedAt: now,
    extra: new Map(),
  }

  await listen(vault, tab, page)
  vault.tabs.set(tab.id, tab)
  recomputePrivate(vault)
  return tab
}

/**
 * A page the browser opened itself (a popup, target=_blank) becomes a tab of
 * the one that opened it, its token's, and that tab's next answer names it.
 * Runs under withVault, so the room for it is counted with every other tab.
 */
async function adoptPopup(vault: VaultBrowser, page: Page): Promise<void> {
  // A page PCP opened itself, attached by now (openTab holds the lock).
  if ([...vault.tabs.values()].some((tab) => tab.page === page)) return

  const opener = await page.opener()
  let parent: Tab | undefined

  if (opener) {
    parent = [...vault.tabs.values()].find((tab) => tab.page === opener)
  } else {
    // A page PCP opened itself (openTab, reopenTab) has no opener, and is
    // attached there. A window opened with "noopener" has none for
    // Playwright, but Chromium still says which page opened it.
    const targetId = await targetIdOf(page)
    const openerId = targetId ? await openerOf(vault.downloads, targetId) : null

    if (!openerId) {
      return
    }

    parent = tabOfFrame(vault, openerId)
  }

  // As of now: the parent's page may be another once the window is a tab.
  const traces = opener ? parent?.traces : undefined

  // A popup a running script opened is closed as it comes: the script
  // reaches nothing but its own tab's site.
  if (!parent || parent.script || vault.tabs.size >= MAX_TABS) {
    await closePopupPage(
      vault,
      page,
      !parent
        ? "the page that opened it is no tab of the assistant's"
        : parent.script
          ? "a script was running in the tab"
          : `the browser has ${MAX_TABS} tabs open, as many as it keeps`,
    )
    return
  }

  const tab = await attach(vault, page, {
    openedBy: parent.openedBy,
    tokenId: parent.tokenId,
    rules: parent.rules,
    privateAllowed: parent.privateAllowed,
    allowedHosts: parent.allowedHosts,
    exit: parent.exit,
    // A window opens in its opener's context, whichever site it goes to.
    persistent: parent.persistent,
    private: parent.private,
    run: parent.run,
  })
  tab.control = parent.control

  // Pages that can reach into each other: not a "noopener" window's.
  if (traces) {
    traces.shared = true
    tab.traces = traces
  }

  const note = notePopup(vault, tab.mainFrameId, parent.mainFrameId)

  if (note) {
    note.tabId = tab.id
    if (!note.url && isShownUrl(page.url())) note.url = page.url()
  }
}

/**
 * Whether PCP opens this address in the persistent profile (#205): one of
 * the owner's sites, while the browser runs with the profile. Never through
 * an exit.
 */
export function wantsPersistent(
  vault: VaultBrowser,
  address: string | URL,
): boolean {
  return (
    vault.persistent !== null &&
    usesPersistentProfile(vault.persistent.sites, address)
  )
}

/**
 * The context PCP opens this address in for a tab without an exit: the
 * persistent profile for one of its sites, the private context for a private
 * address where the tab may reach those, else the snapshot context. The
 * look-up only places the tab; the context's proxy checks every address
 * again as it connects.
 */
export async function placementOf(
  vault: VaultBrowser,
  address: string | URL,
  privateAllowed: boolean,
): Promise<Placement> {
  if (wantsPersistent(vault, address)) {
    return { persistent: true, private: false }
  }

  return {
    persistent: false,
    private:
      privateAllowed && (await resolvesPrivate(new URL(address).hostname)),
  }
}

/**
 * A new, empty tab, through `exit` when given (in that exit's context), else
 * in the context of `persistent` and `private` (placementOf the address it
 * is opened for). Call it under withVault.
 */
export async function openTab(
  vault: VaultBrowser,
  meta: Pick<Tab, "openedBy" | "tokenId" | "rules" | "privateAllowed"> & {
    run?: TabRun | null
  } & Partial<Placement>,
  exit?: TabExit & { dialer: ExitDialer },
): Promise<Tab> {
  if (vault.tabs.size >= MAX_TABS) {
    throw new PcpError(
      "state",
      `The browser has ${MAX_TABS} tabs open, as many as it keeps. Close one first.`,
    )
  }

  const persistent =
    !exit && meta.persistent === true && vault.persistent !== null
  // Through an exit, what the tab may reach decides, whatever the address:
  // names are looked up on the exit's side.
  const isPrivate = exit ? meta.privateAllowed : meta.private === true
  const context = exit
    ? await exitContextFor(vault, exit, isPrivate)
    : await tabContext(vault, { exit: null, persistent, private: isPrivate })
  const page = await openPage(context, vault.mode)

  try {
    return await attach(vault, page, {
      ...meta,
      persistent,
      private: isPrivate,
      exit: exit ? { id: exit.id, name: exit.name, label: exit.label } : null,
    })
  } catch (error) {
    await page.close().catch(() => {})
    closeUnusedExits(vault)
    throw error
  }
}

/** Where a reopened tab is now. */
export type Reopened = { address: string; loaded: boolean }

/**
 * Closes a tab's page and opens a new one in its place, at the address it
 * was at, through the gate as any page is: for a tab whose call passed its
 * deadline, whose page crashed, or that its assistant asked to reset. The
 * tab keeps its id, its token and the sites allowed for it; what the page
 * held (a form half filled, its history) is gone. Calls on the tab wait
 * for it; a second reset while one runs is the same one.
 */
export function reopenTab(vault: VaultBrowser, tab: Tab): Promise<Reopened> {
  tab.reopening ??= (async () => {
    tab.unresponsive = true
    const old = tab.page
    const address = old.url()
    noteTrail(tab, "reopened", address)
    const page = await openPage(await tabContext(vault, tab), vault.mode)

    try {
      await replacePage(vault, tab, page)
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }

    await bounded(old.close(), ACTION_TIMEOUT_MS, "page.close").catch(() => {})

    // Closed meanwhile: the new page goes too.
    if (vault.tabs.get(tab.id) !== tab) {
      await page.close().catch(() => {})
      return { address, loaded: false }
    }

    let loaded = false

    if (/^https?:/i.test(address) && mayOpen(vault, tab, address)) {
      loaded = await page
        .goto(address, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        })
        .then(
          () => true,
          () => false,
        )
    }

    tab.unresponsive = false
    tab.lastUsedAt = Date.now()
    return { address, loaded }
  })().finally(() => {
    tab.reopening = null
  })

  return tab.reopening
}

/**
 * Puts a tab in the context the address PCP is about to open in it belongs
 * to (placementOf): a tab in the snapshot context that is to open one of the
 * persistent profile's sites (#205) moves there, one that is to open a
 * private address it may reach to the private context, and the reverse. A
 * move closes
 * its page and opens a blank one in the other context in its place, as a
 * reset does: the tab keeps its id, its token and the sites allowed for
 * it; what the page held (its history, a form) is gone. A tab with an exit
 * never moves. Call it in the tab's turn (or with the owner holding it),
 * right before the address is opened. Says whether it moved: into the
 * persistent profile, out of it, or between the other two.
 */
export async function placeTab(
  vault: VaultBrowser,
  tab: Tab,
  address: string | URL,
): Promise<"persistent" | "snapshot" | "network" | null> {
  if (tab.exit) return null
  const want = await placementOf(vault, address, tab.privateAllowed)

  if (want.persistent === tab.persistent && want.private === tab.private) {
    return null
  }

  noteTrail(tab, "moved", String(address))
  const old = tab.page
  const from = { persistent: tab.persistent, private: tab.private }
  const page = await openPage(
    await tabContext(vault, { exit: null, ...want }),
    vault.mode,
  )

  try {
    await replacePage(vault, tab, page)
  } catch (error) {
    await page.close().catch(() => {})
    throw error
  }

  // It counts in the context it leaves until its page there is gone.
  await bounded(old.close(), ACTION_TIMEOUT_MS, "page.close").catch(() => {})
  Object.assign(tab, want)
  recomputePrivate(vault)
  if (vault.persistent) vault.persistent.changes++
  return want.persistent
    ? "persistent"
    : from.persistent
      ? "snapshot"
      : "network"
}

/** Marks a call on a tab of the persistent profile: a change to save. */
export function notePersistentUse(vault: VaultBrowser, tab: Tab): void {
  if (tab.persistent && vault.persistent) vault.persistent.changes++
}

/**
 * The owner's sites changed on the Browser page while the browser runs with
 * the persistent profile: tabs open from now on follow them. The tabs
 * already open stay where they are.
 */
export function updatePersistentSites(
  vaultId: string,
  sites: PersistentSite[],
): void {
  const persistent = runningBrowser(vaultId)?.persistent
  if (persistent) persistent.sites = sites
}

/** Whether the gate lets a page read for web_fetch open an address. */
export function solveMayOpen(
  vault: VaultBrowser,
  solve: Solve,
  url: string,
): boolean {
  let parsed: URL

  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  // Its one site, as web_fetch follows redirects only within a site:
  // another one gets its own decision when the assistant asks for it.
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    !isPcpSite(parsed, vault.publicUrl ?? undefined) &&
    siteKey(parsed) === solve.host
  )
}

function fetchContext(
  vault: VaultBrowser,
  privateAllowed: boolean,
): Promise<FetchContext> {
  const existing = vault.fetchContexts.get(privateAllowed)
  if (existing) return existing

  const made = (async () => {
    // A private address only as the site a page here was opened for.
    const proxy = await contextProxy(vault, {
      check: (address, port, host) =>
        verdict(
          vault,
          address,
          port,
          privateAllowed &&
            [...vault.solves.values()].some(
              (solve) => solve.privateAllowed && solve.hostname === host,
            ),
        ),
    })
    const context = await newBrowserContext(
      vault.browser,
      vault.mode,
      optionsThrough(vault, proxy),
    ).catch(async (error) => {
      await closeProxy(vault, proxy)
      throw error
    })
    // A page read for web_fetch opens no windows: the gate refuses what a
    // popup would load, and the window is closed.
    context.on("page", (page) => {
      void page
        .opener()
        .then((opener) => (opener ? page.close() : undefined))
        .catch(() => {})
    })
    return { context, proxy }
  })()
  vault.fetchContexts.set(privateAllowed, made)
  made.catch(() => vault.fetchContexts.delete(privateAllowed))

  return made
}

/**
 * A blank page in the request's fetch context, allowed to open `url`'s site only:
 * for web_fetch (solve.ts). Close it with closeSolvePage.
 */
export async function openSolvePage(
  vault: VaultBrowser,
  { url, privateAllowed }: { url: URL; privateAllowed: boolean },
): Promise<Solve> {
  if (vault.solving >= MAX_SOLVES) {
    throw new PcpError(
      "state",
      `PCP's browser is already reading ${MAX_SOLVES} pages for web_fetch. Try again in a moment.`,
    )
  }

  vault.solving++
  let page: Page | null = null

  try {
    const { context, proxy } = await fetchContext(vault, privateAllowed)
    page = await openPage(context, vault.mode)
    const documents = watchDocuments(page)
    const cdp = await page.context().newCDPSession(page)
    const { frameTree } = await cdp.send("Page.getFrameTree")

    // The window's place is told to the page through this session, which
    // then lasts as long as the page; otherwise it is not needed.
    if (vault.mode === "window") await keepOffScreen(cdp)
    else await cdp.detach().catch(() => {})
    const solve: Solve = {
      page,
      proxy,
      mainFrameId: frameTree.frame.id,
      host: siteKey(url),
      hostname: bareName(url.hostname),
      privateAllowed,
      refused: null,
      documents,
    }

    vault.solves.set(solve.mainFrameId, solve)
    return solve
  } catch (error) {
    vault.solving--
    await page?.close().catch(() => {})
    throw error
  }
}

export async function closeSolvePage(
  vault: VaultBrowser,
  solve: Solve,
): Promise<void> {
  if (vault.solves.get(solve.mainFrameId) === solve) {
    vault.solves.delete(solve.mainFrameId)
  }

  vault.solving = Math.max(0, vault.solving - 1)
  await solve.page.close().catch(() => {})
}

export function getTab(vaultId: string, id: string): Tab | null {
  return runningBrowser(vaultId)?.tabs.get(id) ?? null
}

/**
 * Closes a tab, even one whose call hangs: its page closes under it, and
 * the calls queued on it are answered as for a tab that is gone. Call it
 * under withVault.
 */
export async function closeTab(vault: VaultBrowser, tab: Tab): Promise<void> {
  const note = findPopup(vault, tab.mainFrameId)?.note
  if (note) note.ended ??= { by: "pcp", why: "its tab was closed" }
  vault.tabs.delete(tab.id)
  recomputePrivate(vault)
  await closeHandovers(vault.vaultId, [tab])
  await bounded(tab.page.close(), ACTION_TIMEOUT_MS, "page.close").catch(
    () => {},
  )
  closeUnusedExits(vault)
}

/**
 * A hand-over request an assistant made about a tab: closed with the tab
 * (or the browser), as one nobody can answer any more.
 */
export function noteHandoverRequest(
  vaultId: string,
  tabId: string,
  requestId: string,
): void {
  getTab(vaultId, tabId)?.handoverRequests.add(requestId)
}

/**
 * The open tab a hand-over request is about, or null once that tab is gone
 * (or the browser closed): where the owner answers it (owner-queue.ts).
 */
export function handoverTabOf(
  vaultId: string,
  requestId: string,
): string | null {
  for (const tab of runningBrowser(vaultId)?.tabs.values() ?? []) {
    if (tab.handoverRequests.has(requestId)) {
      return tab.id
    }
  }

  return null
}

/** Tabs that are gone: the hand-overs still waiting about them close. */
async function closeHandovers(vaultId: string, tabs: Tab[]): Promise<void> {
  const ids = tabs.flatMap((tab) => [...tab.handoverRequests])

  if (ids.length === 0) {
    return
  }

  await closePendingRequests(
    {
      vaultId,
      kind: { in: ["browser_handover", "tab_pace"] },
      id: { in: ids },
    },
    "closed",
  ).catch((error) =>
    console.error("[browser] closing a tab's hand-over failed", error),
  )
}

/** Who drives a tab. A hand-over keeps it the owner's until they answer. */
export function setControl(
  tab: Tab,
  control: TabControl,
  { handover = false }: { handover?: boolean } = {},
): void {
  if (control === "assistant" && tab.control === "owner") {
    // Where the owner left it is where the assistant may go on from.
    try {
      tab.allowedHosts.add(siteKey(new URL(tab.page.url())))
    } catch {
      // about:blank and the like have no site.
    }
  }

  tab.control = control
  tab.handoverSince = control === "owner" && handover ? Date.now() : null
}

/** The page's title, or none when the page does not say in time. */
export async function tabTitle(tab: Tab): Promise<string> {
  return askTitle(tab, TITLE_TIMEOUT_MS).catch(() => "")
}

function askTitle(tab: Tab, timeoutMs: number): Promise<string> {
  const asked = tab.page.title().then((whole) => {
    const title = whole.slice(0, 300)
    tab.lastTitle = { url: tab.page.url(), title }
    return title
  })
  return bounded(asked, timeoutMs, "page.title")
}

/** The title for the owner's list: a stuck page's is the one it last had. */
async function listedTitle(tab: Tab): Promise<string> {
  return askTitle(tab, LISTED_TITLE_TIMEOUT_MS).catch(() =>
    tab.lastTitle?.url === tab.page.url() ? tab.lastTitle.title : "",
  )
}

/**
 * A tab as PCP's pages show it. `favicon: false` leaves the icon out (the
 * live view, which sends this again every moment and shows no icon).
 * `listed: true` waits less for its title (the list of every tab).
 */
export async function tabView(
  tab: Tab,
  {
    favicon = true,
    listed = false,
  }: { favicon?: boolean; listed?: boolean } = {},
): Promise<TabView> {
  return {
    id: tab.id,
    url: tab.page.url(),
    title: await (listed ? listedTitle(tab) : tabTitle(tab)),
    favicon: favicon ? tab.favicon : null,
    openedBy: tab.openedBy,
    tokenId: tab.tokenId,
    control: tab.control,
    handover: tab.handoverSince !== null,
    busy: tab.running !== null,
    lastUsedAt: new Date(tab.lastUsedAt).toISOString(),
  }
}

/** Whether the running browser's sign-ins are being saved, or last were not. */
export function signInsSave(vaultId: string): "saving" | "failed" | null {
  const vault = runningBrowser(vaultId)

  if (!vault) return null
  if (vault.saves > 0) return "saving"
  return vault.saveFailed ? "failed" : null
}

export async function listTabs(vaultId: string): Promise<TabView[]> {
  const vault = runningBrowser(vaultId)

  if (!vault) {
    return []
  }

  return Promise.all(
    [...vault.tabs.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((tab) => tabView(tab, { listed: true })),
  )
}

export type BrowserStatus = {
  running: boolean
  sandbox: boolean | null
  tabs: number
  startedAt: string | null
  /**
   * How it runs (launch.ts): with windows on the virtual display, with a
   * window of its own kept off the screen, or headless (also where a
   * display or a window was wanted and did not start). Null when it is not
   * running.
   */
  display: BrowserMode | null
  /** It runs with the persistent profile (#205). */
  persistent: boolean
}

export function browserStatus(vaultId: string): BrowserStatus {
  const vault = runningBrowser(vaultId)

  return {
    persistent: vault?.persistent != null,
    running: vault !== null,
    sandbox: vault?.sandbox ?? null,
    tabs: vault?.tabs.size ?? 0,
    startedAt: vault ? new Date(vault.startedAt).toISOString() : null,
    display: vault?.mode ?? null,
  }
}
