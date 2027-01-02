import fs from "node:fs"
import path from "node:path"
import { buffer } from "node:stream/consumers"
import { crc32, deflateRawSync } from "node:zlib"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken, updateApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer } from "../gateway"
import { loadGatewayServers } from "../gateway-servers"
import { getServer } from "../servers"
import { decideStorePaths, loadStoreLevels } from "../storage/folder-levels"
import { ensureOwnStore } from "../storage/roots"
import { scratchDatabase } from "../test-db"
import { entryCall } from "../test-handles"
import { callServerTool, withStorageFolder } from "../upstream"
import { setupVault } from "../vault"
import {
  listPages,
  openPage,
  openPageFile,
  PAGE_CSP,
  pagesDir,
  prunePages,
  removePage,
  withBridge,
} from "./pages"
import { readZip } from "./zip"

// Web pages published from a store (publish_page): what of a file, a folder
// and a zip goes on the page, who can open it, and when it ends.

const PUBLIC = { publicUrl: "https://pcp.example" }
const DAY = 24 * 60 * 60_000

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string
let token: string
let own: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId, token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    shareFiles: true,
  }))
  own = await ensureOwnStore(ctx)
})

afterEach(async () => {
  await cleanup()
})

async function save(files: Record<string, string | Buffer>): Promise<void> {
  await withStorageFolder(ctx, own, PUBLIC, async (folder) => {
    for (const [name, content] of Object.entries(files)) {
      const at = path.posix.dirname(name)
      if (at !== ".") await folder.makeFolder(at, { parents: true })
      await folder.save(name, Buffer.from(content), { overwrite: true })
    }
  })
}

async function publish(
  args: Record<string, unknown>,
  token = tokenId,
): Promise<CallToolResult> {
  return callServerTool(ctx, await getServer(ctx, own), "publish_page", args, {
    ...PUBLIC,
    tokenId: token,
  })
}

type Published = {
  url: string
  title: string
  files: number
  notPublished?: string[]
}

async function published(args: Record<string, unknown>): Promise<Published> {
  const result = await publish(args)
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
  return result.structuredContent as Published
}

async function refused(args: Record<string, unknown>, token = tokenId) {
  const result = await publish(args, token)
  expect(result.isError).toBe(true)
  expect(await db().hostedPage.count()).toBe(0)
  // Nothing half-published is left.
  expect(fs.existsSync(pagesDir()) ? fs.readdirSync(pagesDir()) : []).toEqual(
    [],
  )
  return JSON.stringify(result.content)
}

/** What list_pages answers this token over /mcp; null where it has no such tool. */
async function listFor(value: string): Promise<unknown[] | null> {
  const scope = { ...(await resolveApiToken(value))!, ...PUBLIC }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)

  try {
    const result = await client.callTool(entryCall("list_pages", {}))
    const [answer] = result.content as Array<{ text: string }>
    return result.isError
      ? null
      : (JSON.parse(answer!.text) as { pages: unknown[] }).pages
  } finally {
    await client.close()
  }
}

const idOf = (url: string) => url.split("/").pop()!

async function read(url: string, at: string, range: string | null = null) {
  const file = await openPageFile(idOf(url), at, range)
  if (!file || !("stream" in file)) throw new Error(`no ${at}`)
  return { ...file, text: (await buffer(file.stream)).toString() }
}

/** A zip as any tool writes one. */
function zipOf(
  files: Array<{ name: string; body: string; size?: number; flags?: number }>,
): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0

  for (const { name, body, size, flags = 0 } of files) {
    const packed = deflateRawSync(body)
    const fields = Buffer.alloc(26)
    fields.writeUInt16LE(20, 0)
    fields.writeUInt16LE(flags, 2)
    fields.writeUInt16LE(8, 4)
    fields.writeUInt32LE(crc32(body), 10)
    fields.writeUInt32LE(packed.length, 14)
    fields.writeUInt32LE(size ?? Buffer.byteLength(body), 18)
    fields.writeUInt16LE(Buffer.byteLength(name), 22)
    const local = Buffer.concat([
      Buffer.from("PK\x03\x04"),
      fields,
      Buffer.from(name),
      packed,
    ])
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    central.push(
      Buffer.concat([
        Buffer.from("PK\x01\x02"),
        Buffer.from([20, 0]),
        fields,
        tail,
        Buffer.from(name),
      ]),
    )
    parts.push(local)
    offset += local.length
  }

  const listed = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write("PK\x05\x06", 0, "latin1")
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(listed.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, listed, end])
}

describe("publishing", () => {
  it("serves one HTML file at a random UUID, with the bridge after its doctype", async () => {
    await save({ "maps/zuid.html": "<!doctype html><h1>Zuid</h1>" })
    const page = await published({ path: "maps/zuid.html", title: "Permits" })

    expect(page.url).toMatch(
      /^https:\/\/pcp\.example\/pages\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(await openPage(idOf(page.url))).toEqual({
      title: "Permits",
      entry: "index.html",
    })
    expect(await read(page.url, "index.html")).toMatchObject({
      type: "text/html; charset=utf-8",
      text: '<!doctype html><script src="/hosted-page/bridge.js"></script><h1>Zuid</h1>',
    })
    // The sandbox never makes a page's scripts PCP's own.
    expect(PAGE_CSP).toMatch(/^sandbox /)
    expect(PAGE_CSP).not.toContain("allow-same-origin")
  })

  it("serves a folder with web types, ranges and folder indexes, without its hidden files", async () => {
    await save({
      "site/index.html": "<p>home",
      "site/js/app.js": "export const a = 1",
      "site/style.css": "p{}",
      "site/about/index.html": "<p>about",
      "site/.env": "KEY=secret",
      "other.txt": "not of the page",
    })
    const page = await published({ path: "site" })

    expect(page).toMatchObject({
      title: "site",
      files: 4,
      notPublished: [".env"],
    })
    expect((await read(page.url, "js/app.js")).type).toBe(
      "text/javascript; charset=utf-8",
    )
    expect((await read(page.url, "style.css")).type).toMatch(/^text\/css/)
    expect(await read(page.url, "js/app.js", "bytes=0-5")).toMatchObject({
      text: "export",
      partial: true,
      size: 18,
    })
    expect(await openPageFile(idOf(page.url), "about", null)).toEqual({
      index: "about/index.html",
    })
    for (const top of ["", "/"]) {
      expect(await openPageFile(idOf(page.url), top, null), top).toEqual({
        index: "index.html",
      })
    }
    for (const none of [".env", "../other.txt", "other.txt", ".."]) {
      expect(await openPageFile(idOf(page.url), none, null), none).toBeNull()
    }
  })

  it("sends the top folder on to the file the page opens with", async () => {
    await save({ "site/map.html": "<p>map", "site/about/index.html": "<p>a" })
    const page = await published({ path: "site" })

    expect(await openPageFile(idOf(page.url), "", null)).toEqual({
      index: "map.html",
    })
  })

  it("serves a zip of a folder without the folder's name or macOS's files", async () => {
    await save({
      "map.zip": zipOf([
        { name: "map/index.html", body: "<p>map" },
        { name: "map/data/zones.geojson", body: '{"a":1}' },
        { name: "__MACOSX/map/._index.html", body: "x" },
      ]),
    })
    const page = await published({ path: "map.zip" })

    expect(page.files).toBe(2)
    expect(await read(page.url, "data/zones.geojson")).toMatchObject({
      text: '{"a":1}',
    })
  })

  it("refuses what is no page, and leaves nothing behind", async () => {
    await save({
      "docs/a.txt": "a",
      "up.zip": zipOf([{ name: "../index.html", body: "x" }]),
      "bomb.zip": zipOf([
        { name: "index.html", body: "x".repeat(10_000), size: 10 },
      ]),
      "locked.zip": zipOf([{ name: "index.html", body: "x", flags: 1 }]),
      "not.zip": "hello",
    })
    expect(await refused({ path: "docs" })).toMatch(/needs an index.html/)
    expect(await refused({ path: "up.zip" })).toMatch(/stays inside/)
    expect(await refused({ path: "bomb.zip" })).toMatch(/damaged/)
    expect(await refused({ path: "locked.zip" })).toMatch(/encrypted/)
    expect(await refused({ path: "not.zip" })).toMatch(/damaged/)
    expect(() => readZip(Buffer.alloc(0))).toThrow(/damaged/)

    const { id: plain } = await createApiToken(ctx, {
      name: "Plain",
      allowAllServers: true,
    })
    expect(await refused({ path: "docs" }, plain)).toMatch(
      /does not share files by link/,
    )
  })

  it("asks about every folder under the one published", async () => {
    await save({ "site/private/a.txt": "x" })
    const { writeFolderLevel } = await import("../storage/folder-levels")
    await writeFolderLevel(ctx, {
      storeId: own,
      tokenId,
      path: "site/private",
      access: "blocked",
    })

    expect(
      decideStorePaths(
        await loadStoreLevels(ctx, tokenId, own),
        { id: own, name: "PCP files" },
        "publish_page",
        { path: "site" },
      ).access,
    ).toBe("blocked")
  })
})

describe("a published page", () => {
  it("keeps no way in at rest, and lists its link for the owner", async () => {
    await save({ "a.html": "<p>findable words" })
    const page = await published({ path: "a.html" })
    const row = await db().hostedPage.findFirstOrThrow()

    for (const column of [row.manifest, row.about]) {
      const text = Buffer.from(column).toString("latin1")
      expect(text).not.toContain(idOf(page.url))
      expect(text).not.toContain("a.html")
    }
    for (const file of fs.readdirSync(pagesDir(), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!file.isFile()) continue
      expect(
        fs.readFileSync(path.join(file.parentPath, file.name), "latin1"),
      ).not.toContain("findable")
    }
    expect(await listPages(ctx)).toMatchObject([
      { href: `/pages/${idOf(page.url)}`, token: "Claude", live: true },
    ])
  })

  it("ends when removed, expired, or its token may make no links", async () => {
    await save({ "a.html": "<p>a" })
    const kept = await published({ path: "a.html" })
    const brief = await published({ path: "a.html", expires_in_days: 2 })
    const later = new Date(Date.now() + 3 * DAY)

    expect(await openPage(idOf(brief.url))).not.toBeNull()
    expect(await openPage(idOf(brief.url), later)).toBeNull()
    expect(await openPage(idOf(kept.url), later)).not.toBeNull()
    expect(await openPage("nope")).toBeNull()

    expect((await prunePages(later)).removed).toBe(1)
    expect(fs.readdirSync(pagesDir())).toHaveLength(1)

    await updateApiToken(ctx, tokenId, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
      shareFiles: false,
    })
    expect(await openPage(idOf(kept.url))).toBeNull()
    expect(await openPageFile(idOf(kept.url), "index.html", null)).toBeNull()
    const [view] = await listPages(ctx)
    expect(view!.live).toBe(false)

    await removePage(ctx, view!.id)
    expect(fs.readdirSync(pagesDir())).toEqual([])
    await expect(removePage(ctx, view!.id)).rejects.toThrow()
  })

  it("gives an assistant the links of its own pages that are up, and no other token's", async () => {
    await save({ "a.html": "<p>a" })
    const first = await published({ path: "a.html", title: "First" })
    const brief = await published({
      path: "a.html",
      title: "Brief",
      expires_in_days: 2,
    })
    const other = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
      shareFiles: true,
    })
    const theirs = await publish({ path: "a.html", title: "Theirs" }, other.id)
    expect(theirs.isError).toBeFalsy()
    const plain = await createApiToken(ctx, {
      name: "Plain",
      allowAllServers: true,
    })

    const { expiresAt } = await db().hostedPage.findFirstOrThrow({
      where: { expiresAt: { not: null } },
    })
    const mine = await listFor(token)
    expect(mine).toHaveLength(2)
    expect(mine).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "First",
          url: first.url,
          files: 1,
          expiresAt: null,
        }),
        expect.objectContaining({
          title: "Brief",
          url: brief.url,
          expiresAt: expiresAt!.toISOString(),
        }),
      ]),
    )
    expect(await listFor(other.token)).toMatchObject([{ title: "Theirs" }])
    expect(await listFor(plain.token)).toBeNull()

    // The owner's list has them all; what expired or was removed is in none.
    expect(await listPages(ctx)).toHaveLength(3)
    await db().hostedPage.updateMany({
      where: { expiresAt: { not: null } },
      data: { expiresAt: new Date(Date.now() - 1000) },
    })
    expect(await listFor(token)).toMatchObject([{ url: first.url }])
    const kept = await listPages(ctx, { tokenId })
    await removePage(ctx, kept[0]!.id)
    expect(await listFor(token)).toEqual([])
  })

  it("leaves its files to the cleanup when its token is deleted", async () => {
    await save({ "a.html": "<p>a" })
    await published({ path: "a.html" })
    await db().apiToken.delete({ where: { id: tokenId } })
    expect(await db().hostedPage.count()).toBe(0)

    // One just made may still be publishing.
    expect((await prunePages()).removed).toBe(0)
    expect((await prunePages(new Date(Date.now() + DAY))).removed).toBe(1)
    expect(fs.readdirSync(pagesDir())).toEqual([])
  })
})

describe("the location bridge", () => {
  it("goes after a doctype, comments before it, and first without one", () => {
    const tag = '<script src="/hosted-page/bridge.js"></script>'
    expect(withBridge("<!-- a -->\n<!DOCTYPE html>\n<html>")).toBe(
      `<!-- a -->\n<!DOCTYPE html>${tag}\n<html>`,
    )
    expect(withBridge("<p>a")).toBe(`${tag}<p>a`)
    expect(withBridge("\uFEFF<!doctype html><p>a")).toBe(
      `\uFEFF<!doctype html>${tag}<p>a`,
    )
    expect(withBridge("<!-- a <!doctype html>")).toBe(
      `${tag}<!-- a <!doctype html>`,
    )
  })

  it("reads a comment to its first end only", () => {
    const tag = '<script src="/hosted-page/bridge.js"></script>'
    const html = "<!-- a --><p>b --><!doctype html>"
    expect(withBridge(html)).toBe(tag + html)
  })

  it("takes any number of comments at the start", () => {
    const tag = '<script src="/hosted-page/bridge.js"></script>'

    // 28 first: enough to tell, and still an answer if each one doubles it.
    for (const count of [28, 100_000]) {
      const comments = "<!-- a -->\n".repeat(count)
      const started = performance.now()
      const without = withBridge(`${comments}<p>a`)
      const after = withBridge(`${comments}<!doctype html><p>a`)
      expect(performance.now() - started).toBeLessThan(1000)
      expect(without === `${tag}${comments}<p>a`).toBe(true)
      expect(after === `${comments}<!doctype html>${tag}<p>a`).toBe(true)
    }
  })
})
