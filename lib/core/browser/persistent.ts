import fs from "node:fs/promises"
import os from "node:os"

import type { Browser, BrowserContext } from "patchright-core"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { PERSISTENT_PAUSE_MS } from "./limits"
import { parsePersistentSites, type PersistentSite } from "./persistent-sites"
import {
  collectProfile,
  openArchive,
  sealArchive,
  type Cookie,
  type ProfileArchive,
} from "./profile-archive"

/**
 * The browser's persistent profile (#205): a real Chromium profile, for the
 * sites the owner chose on the Browser page (persistent-sites.ts), so a
 * site such as Google keeps its sign-in the way a desktop browser does,
 * with every cookie, key and database Chromium keeps, not only the
 * snapshot of cookies and storage the rest of the browser starts from
 * (profile.ts).
 *
 * At rest it is one row, `browser_persistent_profile`: the sites, and the
 * folder as an archive (profile-archive.ts), each sealed under the vault's
 * key with the vault's id. While the browser runs, the folder is unpacked
 * into a folder of its own in memory (a tmpfs, memoryBase: the container's
 * /tmp, or /dev/shm), private to PCP's user, which Chromium runs on as its
 * profile, and which is removed when the browser closes (and by the
 * cleanup, if PCP stopped without closing it). A machine with no such
 * folder (a Mac) has no persistent profile: every site opens in the
 * snapshot context there, and the Browser page says so.
 *
 * The archive is saved back only by a request that holds the key
 * (runtime.ts saveVaultProfile, as the snapshot is): after browser calls,
 * at a hand-over's end, from the owner's Browser page and before a close
 * that has the key. Chromium is held still while its folder is read
 * (pauseChromium), so the copy is what a crash at that moment would leave,
 * which its databases recover from. A close without a key (PCP stopping,
 * a crash) loses what changed since the last save.
 */

export type PersistentSummary = {
  sites: PersistentSite[]
  /** Whether an archive is kept, and what it holds. */
  saved: { size: number; files: number; savedAt: Date } | null
  /** The last save was refused for size: what is kept is older. */
  overLimit: boolean
}

function sitesAad(vaultId: string): string {
  return `browser_persistent_profile:${vaultId}:sites`
}

export async function readPersistentSites(
  ctx: VaultContext,
): Promise<PersistentSite[]> {
  const row = await db().browserPersistentProfile.findUnique({
    where: { vaultId: ctx.vaultId },
    select: { sites: true },
  })

  if (!row?.sites) return []

  try {
    return parsePersistentSites(
      JSON.parse(
        decryptString(ctx.dek, Buffer.from(row.sites), sitesAad(ctx.vaultId)),
      ) as PersistentSite[],
    )
  } catch (error) {
    console.error(
      "[browser] the persistent profile's sites could not be read",
      error,
    )
    return []
  }
}

/** The owner's sites, from the Browser page only. */
export async function writePersistentSites(
  ctx: VaultContext,
  input: readonly (string | PersistentSite)[],
): Promise<PersistentSite[]> {
  const sites = parsePersistentSites(input)
  const sealed =
    sites.length > 0
      ? asBytes(
          encryptString(ctx.dek, JSON.stringify(sites), sitesAad(ctx.vaultId)),
        )
      : null

  await db().browserPersistentProfile.upsert({
    where: { vaultId: ctx.vaultId },
    create: { vaultId: ctx.vaultId, sites: sealed },
    update: { sites: sealed },
  })
  return sites
}

/**
 * The archive, opened with the key; null for none, and for one that does
 * not open (changed, or another vault's), which starts the profile empty
 * and is replaced by its next save.
 */
export async function loadPersistentArchive(
  ctx: VaultContext,
): Promise<ProfileArchive | null> {
  const row = await db().browserPersistentProfile.findUnique({
    where: { vaultId: ctx.vaultId },
    select: { archive: true },
  })

  if (!row?.archive) return null

  try {
    return await openArchive(ctx.dek, ctx.vaultId, Buffer.from(row.archive))
  } catch (error) {
    console.error(
      "[browser] the persistent profile could not be opened; it starts empty",
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

export async function storePersistentArchive(
  ctx: VaultContext,
  archive: ProfileArchive,
): Promise<void> {
  const data = {
    archive: asBytes(await sealArchive(ctx.dek, ctx.vaultId, archive)),
    size: archive.bytes,
    files: archive.entries.length,
    overLimit: false,
    savedAt: new Date(),
  }

  await db().browserPersistentProfile.upsert({
    where: { vaultId: ctx.vaultId },
    create: { vaultId: ctx.vaultId, ...data },
    update: data,
  })
}

/** A save refused for its size: what is kept stays, marked older. */
export async function markPersistentOverLimit(
  ctx: VaultContext,
): Promise<void> {
  await db().browserPersistentProfile.updateMany({
    where: { vaultId: ctx.vaultId },
    data: { overLimit: true },
  })
}

/** Forgets the folder, keeping the sites. */
export async function forgetPersistentArchive(
  ctx: VaultContext,
): Promise<void> {
  await db().browserPersistentProfile.updateMany({
    where: { vaultId: ctx.vaultId },
    data: {
      archive: null,
      size: 0,
      files: 0,
      overLimit: false,
      savedAt: null,
    },
  })
}

export async function persistentSummary(
  ctx: VaultContext,
): Promise<PersistentSummary> {
  const [sites, row] = await Promise.all([
    readPersistentSites(ctx),
    db().browserPersistentProfile.findUnique({
      where: { vaultId: ctx.vaultId },
      select: { size: true, files: true, savedAt: true, overLimit: true },
    }),
  ])

  return {
    sites,
    saved:
      row?.savedAt != null
        ? { size: row.size, files: row.files, savedAt: row.savedAt }
        : null,
    overLimit: row?.overLimit ?? false,
  }
}

// ---- Memory ----------------------------------------------------------------

/** statfs's type of a tmpfs and of a ramfs (linux/magic.h). */
const MEMORY_FILESYSTEMS = new Set([0x01021994, 0x858458f6])

const BASE = Symbol.for("pcp.browser.memoryBase")

/** Tests: where the persistent folder goes (null: none), or undefined to look. */
export function setMemoryBase(base: string | null | undefined): void {
  ;(globalThis as Record<symbol, unknown>)[BASE] = base
}

async function inMemory(dir: string): Promise<boolean> {
  try {
    const stat = await fs.statfs(dir)
    return MEMORY_FILESYSTEMS.has(Number(stat.type))
  } catch {
    return false
  }
}

/**
 * The folder the persistent profile is unpacked under while the browser
 * runs: the system's temporary folder where it is in memory (the
 * container's /tmp, docker-compose.yaml and install.sh), else /dev/shm;
 * null where neither is (a Mac, Windows), and there is no persistent
 * profile.
 */
export async function memoryBase(): Promise<string | null> {
  const set = (globalThis as Record<symbol, unknown>)[BASE]
  if (set !== undefined) return set as string | null
  if (process.platform !== "linux") return null

  for (const dir of [os.tmpdir(), "/dev/shm"]) {
    if (await inMemory(dir)) return dir
  }

  return null
}

// ---- Saving ----------------------------------------------------------------

/**
 * Chromium's processes, as it lists them itself: the browser, its network
 * service (which writes the cookie database), its renderers.
 */
async function chromiumProcesses(browser: Browser): Promise<number[]> {
  const session = await browser.newBrowserCDPSession()

  try {
    const { processInfo } = await session.send("SystemInfo.getProcessInfo")
    return processInfo
      .map((info) => info.id)
      .filter((id) => Number.isInteger(id) && id > 1 && id !== process.pid)
  } finally {
    await session.detach().catch(() => {})
  }
}

function signal(pids: number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name)
    } catch {
      // Gone, or not PCP's to signal.
    }
  }
}

/**
 * Runs `read` with Chromium held still (every process of it stopped), so
 * the folder it reads is whole, and lets it go after PERSISTENT_PAUSE_MS
 * at the latest, refusing the read then. Linux only, where the
 * persistent profile is.
 */
export async function pauseChromium<T>(
  browser: Browser,
  read: () => Promise<T>,
  { pauseMs = PERSISTENT_PAUSE_MS }: { pauseMs?: number } = {},
): Promise<T> {
  const pids = await chromiumProcesses(browser)
  let timer: NodeJS.Timeout | undefined
  signal(pids, "SIGSTOP")

  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error("reading the persistent profile took too long")),
          pauseMs,
        )
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal(pids, "SIGCONT")
  }
}

/** What was read of a running profile for a save, or why it was not. */
export type PersistentRead =
  | { kind: "read"; archive: ProfileArchive }
  | { kind: "over_limit"; message: string }

/**
 * The running profile as a save keeps it: its folder, read while Chromium
 * is held still, and the cookies its context holds now.
 */
export async function readRunningProfile(
  browser: Browser,
  context: BrowserContext,
  dir: string,
): Promise<PersistentRead> {
  const cookies: Cookie[] = await context.cookies()

  try {
    const collected = await pauseChromium(browser, () => collectProfile(dir))
    return { kind: "read", archive: { ...collected, cookies } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/ is over /.test(message)) return { kind: "over_limit", message }
    throw error
  }
}

/** The cookies a save kept, put back as Chromium's jar after the folder. */
export async function restoreCookies(
  context: BrowserContext,
  cookies: Cookie[],
  now = Date.now() / 1000,
): Promise<void> {
  const live = cookies.filter(
    (cookie) => cookie.expires === -1 || cookie.expires > now,
  )
  if (live.length === 0) return
  await context.clearCookies()

  try {
    await context.addCookies(live)
  } catch {
    // One Chromium no longer takes leaves the others as they are.
    for (const cookie of live) {
      await context.addCookies([cookie]).catch(() => {})
    }
  }
}
