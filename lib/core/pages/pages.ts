import { hkdfSync, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import type { Readable } from "node:stream"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, sha256Hex } from "../crypto"
import { dataDir } from "../data-dir"
import { db } from "../db"
import { invalid, notFound, PassOnlyError } from "../errors"
import { newId } from "../ids"
import {
  bareType,
  fileMediaType,
  isTextBytes,
  isTextType,
} from "../media-types"
import { loadResourceLimits } from "../resources/state"
import { newKey, newObjectId, OBJECT_ID, sealBuffer } from "../storage/crypt"
import { objectPath, openSealedObject } from "../storage/encrypted"
import { storedPassOnlyMessage, type StorageFolder } from "../storage/files"
import { localFs } from "../storage/local"
import { splitPath } from "../storage/paths"
import { parseRange } from "../store-links"
import { folderBytes } from "../storage/quota"
import { tokenName } from "../token-names"
import {
  MAX_PAGE_BYTES,
  MAX_PAGE_DEPTH,
  MAX_PAGE_FILES,
  MAX_PAGE_TITLE_CHARS,
  MAX_PAGES,
} from "./limits"
import { readZip } from "./zip"
import { featureOn, requireFeature } from "../edition"

/**
 * Web pages an assistant publishes from a store (publish_page): an HTML
 * file, a folder or a zip of one, copied when published and served at
 * /pages/<random id> to anyone who has the link (app/pages/).
 *
 * The id is a random UUID and the only credential. As with a store's public
 * link (store-links.ts), the row keeps its hash, and a key derived from it
 * opens the manifest, which holds each file's own key: serving a page needs
 * no vault key, and the database and the data folder alone open nothing.
 * The owner's list has the title and the link, sealed under the vault's key;
 * list_pages reads a token its own from there.
 *
 * What a page's scripts can do is kept from PCP in the browser: everything
 * under /pages/<id>/site/ is sent with PAGE_CSP, whose sandbox gives it an
 * origin of its own, so it is never PCP's page, whoever opens it: no
 * session, no storage, no reading PCP's answers. PCP's own page around it
 * (app/pages/[id]/route.ts) asks for the visitor's location and hands it in
 * (public/hosted-page/), since browsers give none to such an origin.
 *
 * A page stays until it expires or the owner removes it, and works only
 * while its token is not revoked and still has `shareFiles`. It outlives the
 * token's own expiry: that is routine, and the page is on the owner's list.
 */

const PAGE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Never allow-same-origin: that would make a page's scripts PCP's own. */
export const PAGE_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock"
export const PAGE_CSP = `sandbox ${PAGE_SANDBOX}`

const BRIDGE = '<script src="/hosted-page/bridge.js"></script>'

/** Types a web page needs that a download never asked for. */
const WEB_TYPES: Record<string, string> = {
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  map: "application/json",
  geojson: "application/geo+json",
  webmanifest: "application/manifest+json",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  ico: "image/x-icon",
}

type PageFile = {
  path: string
  type: string
  size: number
  objectId: string
  /** The file's key, base64. */
  key: string
}

type Manifest = { title: string; entry: string; files: PageFile[] }
type About = { title: string; secret: string; files: number }

/** A file to publish, not read yet. */
type Source = { path: string; size: number; read(): Promise<Buffer> }

export function pagesDir(): string {
  return path.join(dataDir(), "pages")
}

function pageKey(secret: string, id: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.alloc(0),
      `pcp hosted page:${id}`,
      32,
    ),
  )
}

const manifestAad = (id: string) => `hosted_page_manifest:${id}`
const aboutAad = (id: string) => `hosted_page:${id}`

export function pageUrl(publicUrl: string, secret: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/pages/${secret}`
}

function pageMediaType(name: string, bytes: Buffer): string {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""
  const type = Object.hasOwn(WEB_TYPES, extension)
    ? WEB_TYPES[extension]
    : undefined

  if (!type) return fileMediaType(name, bytes)

  return isTextType(type) && isTextBytes(bytes)
    ? `${type}; charset=utf-8`
    : type
}

/**
 * Where the page's doctype ends, or 0 without one. Only white space (a byte
 * order mark is some) and comments may come before it; each is read once, a
 * comment to its first end as a browser reads it.
 */
function doctypeEnd(html: string): number {
  const space = /\s*/y
  let at = 0

  for (;;) {
    space.lastIndex = at
    space.test(html)
    at = space.lastIndex
    if (!html.startsWith("<!--", at)) break

    const end = html.indexOf("-->", at + 4)
    if (end < 0) return 0
    at = end + 3
  }

  const doctype = /<!doctype[^>]*>/iy
  doctype.lastIndex = at
  return doctype.test(html) ? doctype.lastIndex : 0
}

/** The page's HTML with PCP's location bridge before any script of its own. */
export function withBridge(html: string): string {
  // After the doctype, or the browser would lay the page out in quirks mode.
  const at = doctypeEnd(html)
  return html.slice(0, at) + BRIDGE + html.slice(at)
}

const isHtml = (name: string) => /\.html?$/i.test(name)

/**
 * Hidden files (.env, .git) and what macOS adds to a zip never go on a
 * public page by accident.
 */
function leftOut(names: readonly string[]): boolean {
  return names.some((name) => name.startsWith(".") || name === "__MACOSX")
}

async function folderSources(
  folder: StorageFolder,
  top: string,
  skipped: string[],
): Promise<Source[]> {
  const base = splitPath(top)
  const found: Source[] = []
  const queue = [{ path: base.join("/"), depth: 0 }]

  while (queue.length > 0) {
    const next = queue.shift()!
    const listing = await folder.list(next.path)

    if (listing.truncated) {
      throw invalid(
        `${next.path || "The store's top"} holds more files than a page may (${MAX_PAGE_FILES}).`,
      )
    }

    for (const entry of listing.entries) {
      const relative = splitPath(entry.path).slice(base.length).join("/")

      if (leftOut([entry.name])) {
        skipped.push(relative)
      } else if (entry.type === "folder") {
        if (next.depth >= MAX_PAGE_DEPTH) {
          throw invalid("That folder has too many folders inside each other.")
        }
        queue.push({ path: entry.path, depth: next.depth + 1 })
      } else if (entry.type === "file") {
        found.push({
          path: relative,
          size: entry.size ?? 0,
          read: () => readStored(folder, entry.path),
        })
      } else {
        // A link: what it points to was not named, so it is not published.
        skipped.push(relative)
      }

      // Before the next folder is listed: a huge tree stops here.
      checkCount(found.length)
    }
  }

  return found
}

async function readStored(
  folder: StorageFolder,
  at: string,
  maxBytes = MAX_PAGE_BYTES,
): Promise<Buffer> {
  const read = await folder.read(at, maxBytes)

  // A page would read out a part keep named (#158).
  if (read.passOnly) {
    throw new PassOnlyError("", storedPassOnlyMessage(read.path))
  }

  return read.bytes
}

function checkCount(count: number): void {
  if (count > MAX_PAGE_FILES) {
    throw invalid(`A page has at most ${MAX_PAGE_FILES} files.`)
  }
}

function zipSources(zip: Buffer, skipped: string[]): Source[] {
  const files = readZip(zip).flatMap((entry) => {
    // Refuses `..`; an absolute path is read from the zip's top.
    const names = splitPath(entry.name)

    if (names.length === 0) return []

    if (leftOut(names)) {
      skipped.push(names.join("/"))
      return []
    }

    return [{ names, size: entry.size, read: entry.read }]
  })
  checkCount(files.length)

  // A zipped folder holds the folder: its name is not part of the page.
  const top = files[0]?.names[0]
  const nested = files.every(
    ({ names }) => names.length > 1 && names[0] === top,
  )

  return files.map(({ names, size, read }) => ({
    path: names.slice(nested ? 1 : 0).join("/"),
    size,
    read,
  }))
}

/** What a path of a store is as a page: a folder, a zip or an HTML file. */
async function sourcesAt(
  folder: StorageFolder,
  at: string,
  maxBytes: number,
  skipped: string[],
): Promise<Source[]> {
  const name = splitPath(at).at(-1) ?? ""

  if (/\.zip$/i.test(name)) {
    return zipSources(await readStored(folder, at, maxBytes), skipped)
  }

  if (isHtml(name)) {
    const bytes = await readStored(folder, at, maxBytes)
    return [{ path: "index.html", size: bytes.length, read: async () => bytes }]
  }

  return folderSources(folder, at, skipped)
}

/** The file a page opens with: index.html, or its only HTML file. */
function entryOf(files: Source[]): string {
  const top = files.filter((file) => !file.path.includes("/"))
  const index = top.find((file) => /^index\.html?$/i.test(file.path))
  const html = top.filter((file) => isHtml(file.path))

  if (index) return index.path
  if (html.length === 1) return html[0]!.path

  throw invalid(
    "A page needs an index.html at its top, or a single .html file there, to open with.",
  )
}

export type PublishedPage = {
  url: string
  title: string
  files: number
  bytes: number
  expiresAt: Date | null
  /** Hidden files and links that were not published. */
  leftOut: string[]
}

/** Why there is no room for another page of `bytes`, thrown. */
async function checkRoom(ctx: VaultContext, bytes: number): Promise<void> {
  const { storeBytes } = await loadResourceLimits()
  const held = await db().hostedPage.aggregate({
    where: { vaultId: ctx.vaultId },
    _count: true,
    _sum: { bytes: true },
  })

  if (held._count >= MAX_PAGES) {
    throw invalid(
      `PCP keeps at most ${MAX_PAGES} published pages: the owner removes one on PCP's Files page first.`,
    )
  }

  if ((held._sum.bytes ?? 0) + bytes > storeBytes) {
    throw invalid(
      "There is no room for that page: the owner removes others on PCP's Files page, or raises the store's size in PCP's settings, under Resources.",
    )
  }
}

/**
 * Publishes a path of a store, opened for this request (`folder`), as a page
 * of its own: a copy, so later changes to the files do not reach it.
 */
export async function publishPage(
  ctx: VaultContext,
  input: {
    tokenId: string
    publicUrl: string
    folder: StorageFolder
    path: string
    title?: string
    days?: number
  },
  now = new Date(),
): Promise<PublishedPage> {
  requireFeature("publishedPages")

  await checkRoom(ctx, 0)

  const { fileBytes } = await loadResourceLimits()
  const maxBytes = Math.min(MAX_PAGE_BYTES, fileBytes)
  const skipped: string[] = []
  const sources = await sourcesAt(input.folder, input.path, maxBytes, skipped)
  const entry = entryOf(sources)
  const tooLarge = () =>
    invalid(`A page's files are at most ${maxBytes} bytes together.`)

  if (sources.reduce((sum, file) => sum + file.size, 0) > maxBytes) {
    throw tooLarge()
  }

  const paths = new Set(sources.map((file) => file.path))
  if (paths.size !== sources.length) {
    throw invalid("Two of the page's files have the same path.")
  }

  const id = newId()
  const secret = randomUUID()
  const dir = path.join(pagesDir(), id)
  const files: PageFile[] = []
  let taken = 0
  let bytes = 0

  try {
    for (const source of sources) {
      const read = await source.read()

      // Counted as read: a file may have grown since it was listed.
      taken += read.length
      if (taken > maxBytes) throw tooLarge()

      const type = pageMediaType(source.path, read)
      const body =
        bareType(type) === "text/html" && isTextBytes(read)
          ? Buffer.from(withBridge(read.toString("utf8")), "utf8")
          : read

      bytes += body.length

      const objectId = newObjectId()
      const key = newKey()
      const object = objectPath(dir, objectId)
      await fs.mkdir(path.dirname(object), { recursive: true, mode: 0o700 })
      await fs.writeFile(object, sealBuffer(key, objectId, body), {
        flag: "wx",
        mode: 0o600,
      })
      files.push({
        path: source.path,
        type,
        size: body.length,
        objectId,
        key: key.toString("base64"),
      })
    }

    await checkRoom(ctx, bytes)

    const title = input.title?.trim() || splitPath(input.path).at(-1) || "Page"
    const manifest: Manifest = {
      title: title.slice(0, MAX_PAGE_TITLE_CHARS),
      entry,
      files,
    }
    const about: About = {
      title: manifest.title,
      secret,
      files: files.length,
    }
    const expiresAt = input.days
      ? new Date(now.getTime() + input.days * 24 * 60 * 60_000)
      : null

    await db().hostedPage.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        tokenId: input.tokenId,
        secretHash: sha256Hex(secret),
        manifest: asBytes(
          encryptString(
            pageKey(secret, id),
            JSON.stringify(manifest),
            manifestAad(id),
          ),
        ),
        about: asBytes(
          encryptString(ctx.dek, JSON.stringify(about), aboutAad(id)),
        ),
        bytes,
        createdAt: now,
        expiresAt,
      },
    })

    return {
      url: pageUrl(input.publicUrl, secret),
      title: manifest.title,
      files: files.length,
      bytes,
      expiresAt,
      leftOut: skipped,
    }
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true })
    throw error
  }
}

// ---- Serving ------------------------------------------------------------------

/** The live page a link's id names, with its manifest, or null. */
async function findPage(
  secret: string,
  now: Date,
): Promise<{ id: string; manifest: Manifest } | null> {
  if (!PAGE_ID.test(secret)) return null

  const row = await db().hostedPage.findUnique({
    where: { secretHash: sha256Hex(secret) },
    include: { token: { select: { revokedAt: true, shareFiles: true } } },
  })

  if (
    !row ||
    (row.expiresAt && row.expiresAt <= now) ||
    row.token.revokedAt ||
    !row.token.shareFiles
  ) {
    return null
  }

  return {
    id: row.id,
    manifest: JSON.parse(
      decryptString(
        pageKey(secret, row.id),
        Buffer.from(row.manifest),
        manifestAad(row.id),
      ),
    ) as Manifest,
  }
}

/** What PCP's page around a published one shows: its title and first file. */
export async function openPage(
  secret: string,
  now = new Date(),
): Promise<{ title: string; entry: string } | null> {
  if (!featureOn("publishedPages")) {
    return null
  }

  const page = await findPage(secret, now)
  return page && { title: page.manifest.title, entry: page.manifest.entry }
}

export type ServedPageFile = {
  type: string
  size: number
  offset: number
  length: number
  partial: boolean
  stream: Readable
}

/**
 * One file of a page, whole or a range; `index` where the path is a folder
 * with an index.html, or the page's top (the file it opens with), to be sent
 * on to; null for anything else.
 */
export async function openPageFile(
  secret: string,
  at: string,
  range: string | null,
  now = new Date(),
): Promise<
  ServedPageFile | { index: string } | { unsatisfiable: number } | null
> {
  if (!featureOn("publishedPages")) {
    return null
  }

  const page = await findPage(secret, now)

  if (!page) return null

  const file = page.manifest.files.find((each) => each.path === at)

  if (!file) {
    const folder = at.replace(/\/+$/, "")

    // The page's top folder: a link home from it or from a folder in it.
    if (!folder) return { index: page.manifest.entry }

    const index = `${folder}/index.html`
    return page.manifest.files.some((each) => each.path === index)
      ? { index }
      : null
  }

  const asked = parseRange(range, file.size)

  if (asked === "unsatisfiable") return { unsatisfiable: file.size }

  const dir = path.join(pagesDir(), page.id)

  if (
    !OBJECT_ID.test(file.objectId) ||
    !(await fs.stat(objectPath(dir, file.objectId)).catch(() => null))
  ) {
    return null
  }

  return {
    type: file.type,
    size: file.size,
    ...asked,
    stream: openSealedObject(
      localFs(),
      dir,
      file.objectId,
      Buffer.from(file.key, "base64"),
      file.size,
      { offset: asked.offset, length: asked.length },
    ),
  }
}

// ---- The lists: the owner's, and a token's own ----------------------------------

export type PageView = {
  id: string
  title: string
  /** Its path on PCP: /pages/<random id>. */
  href: string
  files: number
  bytes: number
  token: string
  createdAt: Date
  expiresAt: Date | null
  /** False once its token was revoked or may no longer make links. */
  live: boolean
}

/**
 * The pages still up, newest first: every one for the owner's Files page, or
 * only those `tokenId` published, for that assistant (list_pages). A page's
 * link is its only credential, so no token is given another's.
 */
export async function listPages(
  ctx: VaultContext,
  { tokenId, now = new Date() }: { tokenId?: string; now?: Date } = {},
): Promise<PageView[]> {
  if (!featureOn("publishedPages")) {
    return []
  }

  const rows = await db().hostedPage.findMany({
    where: {
      vaultId: ctx.vaultId,
      ...(tokenId === undefined ? {} : { tokenId }),
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    include: { token: true },
    orderBy: { createdAt: "desc" },
  })

  return rows.map((row) => {
    const about = JSON.parse(
      decryptString(ctx.dek, Buffer.from(row.about), aboutAad(row.id)),
    ) as About

    return {
      id: row.id,
      title: about.title,
      href: pageUrl("", about.secret),
      files: about.files,
      bytes: row.bytes,
      token: tokenName(ctx, row.token),
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      live: !row.token.revokedAt && row.token.shareFiles,
    }
  })
}

/** Takes a page down, its files with it. */
export async function removePage(ctx: VaultContext, id: string): Promise<void> {
  const { count } = await db().hostedPage.deleteMany({
    where: { id, vaultId: ctx.vaultId },
  })

  if (count === 0) throw notFound("That page")

  await fs.rm(path.join(pagesDir(), id), { recursive: true, force: true })
}

/** Files of a page no row names are left this long: it is being published. */
const ORPHAN_PAGE_AGE_MS = 60 * 60_000

/**
 * Pages past their time, and folders no page names any more (its token or
 * vault went, or publishing was cut off); for the cleanup, by names and
 * dates alone.
 */
export async function prunePages(
  now = new Date(),
): Promise<{ removed: number; freedBytes: number }> {
  const expired = await db().hostedPage.findMany({
    where: { expiresAt: { lte: now } },
    select: { id: true, bytes: true },
  })
  let removed = 0
  let freedBytes = 0

  for (const { id, bytes } of expired) {
    await db().hostedPage.deleteMany({ where: { id } })
    await fs.rm(path.join(pagesDir(), id), { recursive: true, force: true })
    removed++
    freedBytes += bytes
  }

  const names = await fs.readdir(pagesDir()).catch(() => [])
  const known = new Set(
    (
      await db().hostedPage.findMany({
        where: { id: { in: names } },
        select: { id: true },
      })
    ).map((row) => row.id),
  )

  for (const name of names) {
    if (known.has(name)) continue

    const dir = path.join(pagesDir(), name)
    const stat = await fs.lstat(dir).catch(() => null)

    if (stat && now.getTime() - stat.mtimeMs > ORPHAN_PAGE_AGE_MS) {
      freedBytes += await folderBytes(dir)
      await fs.rm(dir, { recursive: true, force: true })
      removed++
    }
  }

  return { removed, freedBytes }
}
