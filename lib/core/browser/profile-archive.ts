import type { Dirent } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gunzip, gzip } from "node:zlib"

import type { BrowserContext } from "patchright-core"

import { decrypt, encrypt } from "../crypto"
import {
  MAX_PERSISTENT_PATH_BYTES,
  MAX_PERSISTENT_PATH_DEPTH,
  MAX_PERSISTENT_PROFILE_BYTES,
  MAX_PERSISTENT_PROFILE_FILES,
} from "./limits"

/**
 * The persistent profile's folder as it is kept (#205, persistent.ts): its
 * files and folders packed into one buffer, Chromium's caches, crash
 * reports, history and open-tab sessions left out, with the cookies
 * Chromium held in memory at the time beside them (it writes its cookie
 * database only every half a minute or so, and the jar in memory is the
 * newer). Gzipped, then sealed with AES-256-GCM under the vault's data key,
 * "browser_persistent_profile:<vaultId>" as associated data.
 *
 * Opened only whole: a changed byte fails the seal, and the pack is read
 * strictly, every path relative and inside the folder, within the limits.
 * Written back only into a folder made for it, never over anything.
 *
 * The pack: "PCPP", a version byte, the cookies as JSON (a 32-bit length,
 * then the text), then each entry: a kind byte (1 a folder, 2 a file), the
 * path's length (16 bits) and UTF-8 bytes, and for a file its length (32
 * bits) and bytes. Lengths big-endian.
 */

export type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number]

/** A folder (no data) or a file, by its path inside the profile. */
export type ProfileEntry = { path: string; data?: Buffer }

export type ProfileArchive = {
  entries: ProfileEntry[]
  cookies: Cookie[]
  /** The bytes of its files. */
  bytes: number
}

const MAGIC = Buffer.from("PCPP")
const VERSION = 1
const FOLDER = 1
const FILE = 2

/**
 * Left out wherever they are in the folder: what Chromium makes again by
 * itself (caches of pages, scripts and shaders, components), what is no
 * one's sign-in (crash reports, metrics, where the browser went and which
 * tabs it had), and what a profile holds only while it runs (the singleton
 * links, which collectProfile skips as links anyway).
 */
const LEFT_OUT = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GraphiteDawnCache",
  "GrShaderCache",
  "ShaderCache",
  "Crashpad",
  "Crash Reports",
  "BrowserMetrics",
  "component_crx_cache",
  "extensions_crx_cache",
  "optimization_guide_model_store",
  "segmentation_platform",
  "Safe Browsing",
  "Service Worker",
  "blob_storage",
  "Sessions",
  "Session Storage",
  "Current Session",
  "Current Tabs",
  "Last Session",
  "Last Tabs",
  "History",
  "History-journal",
  "Visited Links",
  "Top Sites",
  "Top Sites-journal",
  "Favicons",
  "Favicons-journal",
  "Shortcuts",
  "Shortcuts-journal",
  "Network Action Predictor",
  "Network Action Predictor-journal",
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
])

function leftOut(name: string): boolean {
  return LEFT_OUT.has(name) || name.endsWith(".pma")
}

/** Whether a path names something inside the folder, and nothing else. */
function checkPath(relative: string): void {
  const bytes = Buffer.byteLength(relative)
  const parts = relative.split("/")

  if (
    bytes === 0 ||
    bytes > MAX_PERSISTENT_PATH_BYTES ||
    parts.length > MAX_PERSISTENT_PATH_DEPTH ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("the profile's archive holds a path outside its folder")
  }
}

/**
 * The profile's folder as it is now: every file and folder but the left-out
 * ones, never through a link (one is skipped, as is anything but a file or
 * a folder). Over `maxBytes` or `maxFiles`, refused.
 */
export async function collectProfile(
  root: string,
  {
    maxBytes = MAX_PERSISTENT_PROFILE_BYTES,
    maxFiles = MAX_PERSISTENT_PROFILE_FILES,
  }: { maxBytes?: number; maxFiles?: number } = {},
): Promise<Omit<ProfileArchive, "cookies">> {
  const entries: ProfileEntry[] = []
  let bytes = 0

  async function walk(relative: string): Promise<void> {
    let listed: Dirent[]

    try {
      listed = await fs.readdir(path.join(root, relative), {
        withFileTypes: true,
      })
    } catch (error) {
      // A folder Chromium removed as it was read is not there to keep.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }

    for (const item of listed.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (leftOut(item.name)) continue
      const inside = relative ? `${relative}/${item.name}` : item.name

      if (!item.isDirectory() && !item.isFile()) continue
      if (entries.length >= maxFiles) {
        throw new Error(
          `the persistent profile is over ${maxFiles} files and folders`,
        )
      }

      checkPath(inside)

      if (item.isDirectory()) {
        entries.push({ path: inside })
        await walk(inside)
        continue
      }

      let data: Buffer

      try {
        data = await fs.readFile(path.join(root, inside), { flag: "r" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }

      bytes += data.length

      if (bytes > maxBytes) {
        throw new Error(
          `the persistent profile is over ${Math.round(maxBytes / 1024 / 1024)} MB`,
        )
      }

      entries.push({ path: inside, data })
    }
  }

  await walk("")
  return { entries, bytes }
}

export function packProfile(archive: ProfileArchive): Buffer {
  const parts: Buffer[] = [MAGIC, Buffer.from([VERSION])]
  const cookies = Buffer.from(JSON.stringify(archive.cookies))
  const cookieLength = Buffer.alloc(4)
  cookieLength.writeUInt32BE(cookies.length)
  parts.push(cookieLength, cookies)

  for (const entry of archive.entries) {
    const name = Buffer.from(entry.path)
    const head = Buffer.alloc(3)
    head.writeUInt8(entry.data ? FILE : FOLDER, 0)
    head.writeUInt16BE(name.length, 1)
    parts.push(head, name)

    if (entry.data) {
      const size = Buffer.alloc(4)
      size.writeUInt32BE(entry.data.length)
      parts.push(size, entry.data)
    }
  }

  return Buffer.concat(parts)
}

/** A pack read back, strictly: any length past its end or path out refuses it. */
export function unpackProfile(packed: Buffer): ProfileArchive {
  let at = 0
  const take = (length: number): Buffer => {
    if (length < 0 || at + length > packed.length) {
      throw new Error("the profile's archive is cut short")
    }
    const part = packed.subarray(at, at + length)
    at += length
    return part
  }

  if (!take(4).equals(MAGIC) || take(1)[0] !== VERSION) {
    throw new Error("this is not a profile archive PCP reads")
  }

  const cookies = JSON.parse(
    take(take(4).readUInt32BE()).toString("utf8"),
  ) as unknown

  if (!Array.isArray(cookies)) {
    throw new Error("the profile's archive has no cookie list")
  }

  const entries: ProfileEntry[] = []
  let bytes = 0

  while (at < packed.length) {
    const kind = take(1)[0]
    const name = take(take(2).readUInt16BE()).toString("utf8")
    checkPath(name)

    if (kind === FOLDER) {
      entries.push({ path: name })
    } else if (kind === FILE) {
      const data = Buffer.from(take(take(4).readUInt32BE()))
      bytes += data.length
      entries.push({ path: name, data })
    } else {
      throw new Error("the profile's archive has an entry PCP does not read")
    }

    if (
      entries.length > MAX_PERSISTENT_PROFILE_FILES ||
      bytes > MAX_PERSISTENT_PROFILE_BYTES
    ) {
      throw new Error("the profile's archive is over the limit")
    }
  }

  return { entries, cookies: cookies as Cookie[], bytes }
}

export function archiveAad(vaultId: string): string {
  return `browser_persistent_profile:${vaultId}`
}

export async function sealArchive(
  dek: Buffer,
  vaultId: string,
  archive: ProfileArchive,
): Promise<Buffer> {
  const packed = await promisify(gzip)(packProfile(archive))
  return encrypt(dek, packed, archiveAad(vaultId))
}

/** Opens a sealed archive: refused whole for a changed byte or another row. */
export async function openArchive(
  dek: Buffer,
  vaultId: string,
  blob: Buffer,
): Promise<ProfileArchive> {
  const packed = decrypt(dek, blob, archiveAad(vaultId))
  const raw = await promisify(gunzip)(packed, {
    // The files, the cookies and every entry's own bytes, at most.
    maxOutputLength:
      MAX_PERSISTENT_PROFILE_BYTES +
      MAX_PERSISTENT_PROFILE_FILES * (MAX_PERSISTENT_PATH_BYTES + 8) +
      16 * 1024 * 1024,
  })
  return unpackProfile(raw)
}

/**
 * Writes an archive's folders and files into `dir`, a folder this makes
 * (private to PCP's user), never one that is there already, so nothing in it
 * is a link a path could follow.
 */
export async function writeProfile(
  dir: string,
  archive: Pick<ProfileArchive, "entries">,
): Promise<void> {
  await fs.mkdir(dir, { mode: 0o700 })

  for (const entry of archive.entries) {
    checkPath(entry.path)
    const target = path.join(dir, ...entry.path.split("/"))

    if (!entry.data) {
      await fs.mkdir(target, { recursive: true, mode: 0o700 })
      continue
    }

    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    await fs.writeFile(target, entry.data, { flag: "wx", mode: 0o600 })
  }
}
