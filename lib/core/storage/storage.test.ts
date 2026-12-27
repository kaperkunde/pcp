import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { getServer } from "../servers"
import { closeAllSshConnections } from "../ssh/client"
import { startFakeSsh, type FakeSsh } from "../ssh/fake-server"
import { createSshServer } from "../ssh/hosts"
import { scratchDatabase } from "../test-db"
import {
  keepBytes,
  openResult,
  resultKeepers,
  resultOpener,
} from "../tool-results"
import {
  callServerTool,
  deliverUploads,
  openStorageDownload,
  syncServerTools,
  withStorageFolder,
} from "../upstream"
import { createUploadLink, uploadToPage } from "../upload-links"
import { setupVault } from "../vault"
import { writeFolderLevel } from "./folder-levels"
import { OBJECTS_FOLDER, PART_FILE_AGE_MS } from "./limits"
import { createStorageRoot, loadStorageRoot, updateStorageRoot } from "./roots"
import { toolsWhere } from "../test-servers"

// Storage roots end to end in the core: an SSH server the owner added and
// checked, a folder on it (a temporary directory, served by the test
// server's SFTP), and its tools called through upstream.ts like any
// server's, with kept results going in and out.

const PUBLIC = { publicUrl: "http://localhost:3000" }
const OWNER = { ...PUBLIC, byOwner: true }

let cleanup: () => Promise<void>
let ctx: VaultContext
let fake: FakeSsh
let authorized: string | null
let base: string
let top: string
let outside: string
let tokenId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pcp-store-")))
  top = path.join(base, "share")
  outside = path.join(base, "private")
  fs.mkdirSync(top)
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, "secret.txt"), "not yours")
  authorized = null
  fake = await startFakeSsh({
    authorizedKey: () => authorized,
    run: () => ({}),
    sftp: true,
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
  }))
})

afterEach(async () => {
  closeAllSshConnections()
  await fake.close()
  await cleanup()
  fs.rmSync(base, { recursive: true, force: true })
})

/** Every file under a folder, by its full path. */
function filesUnder(folder: string): string[] {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
}

/** An SSH server the owner added, put PCP's key on and checked. */
async function pinnedHost({ check = true } = {}) {
  const { id } = await createSshServer(ctx, {
    name: "Files box",
    host: "127.0.0.1",
    port: fake.port,
    username: "deploy",
  })
  authorized = (await getServer(ctx, id)).sshPublicKey
  if (check) await syncServerTools(ctx, await getServer(ctx, id), OWNER)
  return id
}

async function addRoot({
  readOnly = false,
  umask = "002",
  check = true,
  mode = "plain",
}: {
  readOnly?: boolean
  umask?: string
  check?: boolean
  mode?: string | null
} = {}) {
  const hostId = await pinnedHost({ check })
  const { id } = await createStorageRoot(ctx, hostId, {
    name: "Scans",
    path: top,
    writeAs: "badpirate",
    umask,
    readOnly,
    // These tests read the folder's files as they are.
    mode,
  })
  return id
}

async function call(
  id: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return callServerTool(ctx, await getServer(ctx, id), tool, args, {
    ...PUBLIC,
    tokenId,
    ...{
      keep: resultKeepers(ctx, tokenId).text,
      keepBytes: resultKeepers(ctx, tokenId).bytes,
    },
    open: resultOpener(ctx, tokenId),
  })
}

function data(result: CallToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
  return result.structuredContent as Record<string, unknown>
}

function refusal(result: CallToolResult): string {
  expect(result.isError).toBe(true)
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

async function toolNames(id: string) {
  return (await toolsWhere(ctx, { serverId: id })).map((tool) => tool.name)
}

describe("adding a storage folder", () => {
  it("offers the file tools, and a read-only folder only the reading ones", async () => {
    const id = await addRoot()
    expect(await toolNames(id)).toEqual([
      "delete",
      "find_files",
      "get_file",
      "list_folder",
      "make_folder",
      "move",
      "publish_page",
      "save_file",
      "share_file",
    ])

    const sync = await syncServerTools(ctx, await getServer(ctx, id), OWNER)
    expect(sync).toEqual({ status: "ok", message: "", toolCount: 9 })
    // The check wrote and removed a part file, and left nothing.
    expect(fs.readdirSync(top)).toEqual([])

    await updateStorageRoot(ctx, id, {
      name: "Scans",
      path: top,
      umask: "002",
      readOnly: true,
    })
    expect(await toolNames(id)).toEqual([
      "find_files",
      "get_file",
      "list_folder",
      "publish_page",
      "share_file",
    ])
    expect(
      refusal(await call(id, "save_file", { path: "a.txt", text: "x" })),
    ).toMatch(/read-only in PCP/)
    expect(fs.readdirSync(top)).toEqual([])
  })

  it("keeps a new folder's files encrypted unless plain was chosen", async () => {
    // No mode, as a form that sends none: encrypted, with a key of its own.
    const id = await addRoot({ mode: null })
    expect((await loadStorageRoot(ctx, id)).root).toMatchObject({
      mode: "encrypted",
      backend: "sftp",
    })
    expect((await loadStorageRoot(ctx, id)).root.storeKey).not.toBeNull()

    const saved = await call(id, "save_file", {
      path: "secret-plan.txt",
      text: "for the owner only",
    })
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy()
    // The server holds only objects: no name, no text.
    expect(fs.readdirSync(top)).toEqual([OBJECTS_FOLDER])
    const onDisk = filesUnder(path.join(top, OBJECTS_FOLDER))
    expect(onDisk.length).toBeGreaterThan(0)
    for (const file of onDisk) {
      expect(path.basename(file)).not.toContain("secret-plan")
      expect(fs.readFileSync(file).toString("latin1")).not.toContain(
        "for the owner only",
      )
    }

    const listed = await call(id, "list_folder", {})
    expect(JSON.stringify(listed.content)).toContain("secret-plan.txt")
  })

  it("keeps a plain folder's files as they are, and refuses a mode it does not know", async () => {
    const id = await addRoot({ mode: "plain" })
    expect((await loadStorageRoot(ctx, id)).root).toMatchObject({
      mode: "plain",
      storeKey: null,
    })
    await call(id, "save_file", { path: "a.txt", text: "as it is" })
    expect(fs.readFileSync(path.join(top, "a.txt"), "utf8")).toBe("as it is")

    const hostId = await pinnedHost()
    await expect(
      createStorageRoot(ctx, hostId, {
        name: "x",
        path: "/srv",
        readOnly: false,
        mode: "scrambled",
      }),
    ).rejects.toThrow(/encrypted or plain/)
  })

  it("refuses a folder on anything but an SSH server, and a relative path", async () => {
    const hostId = await pinnedHost()
    await expect(
      createStorageRoot(ctx, hostId, {
        name: "x",
        path: "srv/files",
        readOnly: false,
      }),
    ).rejects.toThrow(/starting with \//)
    await expect(
      createStorageRoot(ctx, hostId, {
        name: "x",
        path: "/srv",
        umask: "9",
        readOnly: false,
      }),
    ).rejects.toThrow(/umask/)
  })

  it("does not connect to an SSH server whose host key the owner has not pinned", async () => {
    const id = await addRoot({ check: false })
    const answer = refusal(await call(id, "list_folder", {}))
    expect(answer).toMatch(/not pinned/)
    expect(fake.sftpRequests).toEqual([])
  })
})

describe("staying inside the folder", () => {
  it("refuses .. before anything connects", async () => {
    const id = await addRoot()
    const answer = refusal(
      await call(id, "get_file", { path: "../private/secret.txt" }),
    )
    expect(answer).toMatch(/leave out \.\./)
    expect(fake.sftpRequests).toEqual([])
  })

  it("does not follow a link that leads out, to list, read or write", async () => {
    const id = await addRoot()
    fs.symlinkSync(outside, path.join(top, "escape"))
    fs.symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(top, "secret.txt"),
    )

    const listed = data(await call(id, "list_folder", {}))
    expect(listed.entries).toEqual([
      expect.objectContaining({
        name: "escape",
        type: "link",
        points: "outside",
      }),
      expect.objectContaining({
        name: "secret.txt",
        type: "link",
        points: "outside",
      }),
    ])

    expect(refusal(await call(id, "list_folder", { path: "escape" }))).toMatch(
      /leads out of the folder/,
    )
    expect(refusal(await call(id, "get_file", { path: "secret.txt" }))).toMatch(
      /leads out of the folder/,
    )
    expect(
      refusal(await call(id, "get_file", { path: "escape/secret.txt" })),
    ).toMatch(/leads out of the folder/)
    expect(
      refusal(
        await call(id, "save_file", { path: "escape/new.txt", text: "x" }),
      ),
    ).toMatch(/leads out of the folder/)
    expect(fs.readdirSync(outside)).toEqual(["secret.txt"])

    // Deleting the link deletes the link, never what it points to.
    data(await call(id, "delete", { path: "escape" }))
    expect(fs.existsSync(path.join(top, "escape"))).toBe(false)
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe(
      "not yours",
    )
  })

  it("follows a link that stays inside", async () => {
    const id = await addRoot()
    fs.mkdirSync(path.join(top, "real"))
    fs.writeFileSync(path.join(top, "real", "a.txt"), "inside")
    fs.symlinkSync(path.join(top, "real"), path.join(top, "alias"))

    const got = data(await call(id, "get_file", { path: "alias/a.txt" }))
    expect(got).toMatchObject({ name: "a.txt", text: "inside" })
  })
})

describe("saving files", () => {
  it("writes whole or not at all, with the folder's umask, and never over a file unless asked", async () => {
    const id = await addRoot({ umask: "027" })
    const saved = data(
      await call(id, "save_file", { path: "notes.txt", text: "first" }),
    )
    expect(saved).toMatchObject({
      path: "notes.txt",
      saved: "created",
      size: 5,
    })
    expect(fs.readFileSync(path.join(top, "notes.txt"), "utf8")).toBe("first")
    expect(fs.statSync(path.join(top, "notes.txt")).mode & 0o777).toBe(0o640)
    // Written under a part name, then renamed into place.
    expect(
      fake.sftpRequests.some((line) =>
        /^OPEN .*notes\.txt\.[0-9a-f]{8}\.pcp-part$/.test(line),
      ),
    ).toBe(true)

    expect(
      refusal(
        await call(id, "save_file", { path: "notes.txt", text: "second" }),
      ),
    ).toMatch(/there already.*overwrite: true/)
    expect(fs.readFileSync(path.join(top, "notes.txt"), "utf8")).toBe("first")

    const replaced = data(
      await call(id, "save_file", {
        path: "notes.txt",
        text: "second",
        overwrite: true,
      }),
    )
    expect(replaced).toMatchObject({ saved: "replaced" })
    expect(fs.readFileSync(path.join(top, "notes.txt"), "utf8")).toBe("second")
    expect(fs.readdirSync(top)).toEqual(["notes.txt"])
  })

  it("hides part files, and removes PCP's own once they are old", async () => {
    const id = await addRoot()
    fs.mkdirSync(path.join(top, "sub"))
    const old = new Date(Date.now() - PART_FILE_AGE_MS - 60_000)
    const write = (name: string, at?: Date) => {
      fs.writeFileSync(path.join(top, name), "half")
      if (at) fs.utimesSync(path.join(top, name), at, at)
    }
    write("a.txt", old)
    write("stale.txt.0123abcd.pcp-part", old)
    write("fresh.txt.0123abcd.pcp-part")
    // Not a name PCP makes: another app's, left alone.
    write("other.pcp-part", old)
    write("sub/deep.txt.0123abcd.pcp-part", old)

    const names = async () =>
      (
        data(await call(id, "list_folder", {})).entries as Array<{
          name: string
        }>
      ).map((entry) => entry.name)
    const settings = { name: "Scans", path: top, umask: "002" }

    // Read-only: hidden, nothing removed.
    await updateStorageRoot(ctx, id, { ...settings, readOnly: true })
    expect(await names()).toEqual(["sub", "a.txt"])
    data(await call(id, "find_files", { name: "*" }))
    expect(fs.readdirSync(top)).toHaveLength(5)
    expect(fs.readdirSync(path.join(top, "sub"))).toHaveLength(1)

    await updateStorageRoot(ctx, id, { ...settings, readOnly: false })
    expect(await names()).toEqual(["sub", "a.txt"])
    expect(fs.readdirSync(top).sort()).toEqual([
      "a.txt",
      "fresh.txt.0123abcd.pcp-part",
      "other.pcp-part",
      "sub",
    ])

    // A find goes further down.
    data(await call(id, "find_files", { name: "*" }))
    expect(fs.readdirSync(path.join(top, "sub"))).toEqual([])
    expect(fs.readdirSync(top)).toHaveLength(4)
  })

  it("keeps the old file when a replace fails half way", async () => {
    const id = await addRoot()
    data(await call(id, "save_file", { path: "notes.txt", text: "first" }))
    // The part file cannot be renamed into place.
    const rename = fs.renameSync
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).endsWith(".pcp-part")) throw new Error("no")
      rename(from, to)
    })

    try {
      await call(id, "save_file", {
        path: "notes.txt",
        text: "second",
        overwrite: true,
      }).catch(() => {})
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }

    expect(fs.readdirSync(top)).toEqual(["notes.txt"])
    expect(fs.readFileSync(path.join(top, "notes.txt"), "utf8")).toBe("first")
  })

  it("refuses a part name and a folder that is not there", async () => {
    const id = await addRoot()
    expect(
      refusal(await call(id, "save_file", { path: "x.pcp-part", text: "x" })),
    ).toMatch(/PCP's own/)
    expect(
      refusal(
        await call(id, "save_file", { path: "no/such/x.txt", text: "x" }),
      ),
    ).toMatch(/nothing there/)
  })

  it("moves a file between tools as a handle, never through the answer", async () => {
    const id = await addRoot()
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.from([0, 1, 2, 255, 254]),
    ])
    fs.mkdirSync(path.join(top, "in"))
    fs.writeFileSync(path.join(top, "in", "scan.pdf"), pdf)

    const got = data(await call(id, "get_file", { path: "in/scan.pdf" }))
    expect(got).toMatchObject({
      name: "scan.pdf",
      size: pdf.length,
      type: "application/pdf",
    })
    expect(JSON.stringify(got)).not.toContain("%PDF")
    const handle = got.result as { $result: string }
    const opened = await openResult(ctx, { tokenId, id: handle.$result })
    expect(opened?.bytes().equals(pdf)).toBe(true)

    data(await call(id, "make_folder", { path: "out/2026", parents: true }))
    data(
      await call(id, "save_file", {
        path: "out/2026/scan.pdf",
        file: { $result: handle.$result },
      }),
    )
    expect(
      fs.readFileSync(path.join(top, "out", "2026", "scan.pdf")).equals(pdf),
    ).toBe(true)
  })

  it("refuses a handle the token does not have before anything connects", async () => {
    const id = await addRoot()
    const { id: otherToken } = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
      serverIds: [],
    })
    const theirs = await keepBytes(ctx, {
      tokenId: otherToken,
      serverId: null,
      toolName: "get_file",
      bytes: Buffer.from("theirs"),
      mediaType: "text/plain",
      name: "theirs.txt",
    })
    const before = fake.sftpRequests.length

    const answer = refusal(
      await call(id, "save_file", {
        path: "theirs.txt",
        file: { $result: theirs.id },
      }),
    )
    expect(answer).toMatch(/not there for this token/)
    expect(fake.sftpRequests.length).toBe(before)
    expect(fs.existsSync(path.join(top, "theirs.txt"))).toBe(false)
  })
})

describe("folders, moving and deleting", () => {
  it("finds, moves and deletes inside the folder", async () => {
    const id = await addRoot()
    fs.mkdirSync(path.join(top, "a", "b"), { recursive: true })
    fs.writeFileSync(path.join(top, "a", "one.pdf"), "1")
    fs.writeFileSync(path.join(top, "a", "b", "two.PDF"), "2")
    fs.writeFileSync(path.join(top, "a", "b", "three.txt"), "3")

    const found = data(await call(id, "find_files", { name: "*.pdf" }))
    expect(
      (found.matches as Array<{ path: string }>).map((match) => match.path),
    ).toEqual(["a/b/two.PDF", "a/one.pdf"])

    expect(refusal(await call(id, "move", { from: "a", to: "a/b/a" }))).toMatch(
      /into itself/,
    )
    expect(
      refusal(
        await call(id, "move", { from: "a/one.pdf", to: "a/b/three.txt" }),
      ),
    ).toMatch(/overwrite: true/)
    data(await call(id, "move", { from: "a/one.pdf", to: "a/b/one.pdf" }))
    expect(fs.existsSync(path.join(top, "a", "b", "one.pdf"))).toBe(true)

    expect(refusal(await call(id, "delete", { path: "a" }))).toMatch(
      /not empty.*recursive: true/,
    )
    expect(refusal(await call(id, "delete", { path: "" }))).toMatch(
      /folder itself/,
    )
    const removed = data(
      await call(id, "delete", { path: "a", recursive: true }),
    )
    expect(removed).toMatchObject({ path: "a", type: "folder", removed: 5 })
    expect(fs.readdirSync(top)).toEqual([])
  })
})

describe("levels per folder (#238)", () => {
  async function levelled(mode: string) {
    const id = await addRoot({ mode })
    fs.mkdirSync(path.join(top, "Kevin", "private"), { recursive: true })
    fs.mkdirSync(path.join(top, "Kevin", "ask"), { recursive: true })
    fs.writeFileSync(path.join(top, "Kevin", "private", "sig.pdf"), "%PDF-1 s")
    fs.writeFileSync(path.join(top, "Kevin", "ask", "stamp.pdf"), "%PDF-1 a")
    fs.writeFileSync(path.join(top, "Kevin", "notes.pdf"), "%PDF-1 n")
    await writeFolderLevel(ctx, {
      storeId: id,
      path: "Kevin/private",
      tokenId: null,
      access: "blocked",
    })
    await writeFolderLevel(ctx, {
      storeId: id,
      path: "Kevin/ask",
      tokenId,
      access: "ask",
    })
    return id
  }

  async function passed(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    folders: string[],
  ) {
    const opener = resultOpener(ctx, tokenId)
    return callServerTool(ctx, await getServer(ctx, id), tool, args, {
      ...PUBLIC,
      tokenId,
      keep: resultKeepers(ctx, tokenId).text,
      keepBytes: resultKeepers(ctx, tokenId).bytes,
      open: opener,
      folderPass: {
        folders: new Set(folders.map((folder) => `${id}\n${folder}`)),
        results: new Set(),
      },
    })
  }

  it("hides a blocked folder from listings and finds, and skips one that asks", async () => {
    const id = await levelled("plain")

    const listed = data(await call(id, "list_folder", { path: "Kevin" }))
    expect(
      (listed.entries as Array<{ name: string }>).map((entry) => entry.name),
    ).toEqual(["ask", "notes.pdf"])

    const found = data(await call(id, "find_files", { name: "*.pdf" }))
    expect(
      (found.matches as Array<{ path: string }>).map((match) => match.path),
    ).toEqual(["Kevin/notes.pdf"])
    expect(found.not_searched).toEqual(["Kevin/ask"])
  })

  it("refuses a link into a blocked or asking folder, whatever its name", async () => {
    const id = await levelled("plain")
    fs.symlinkSync(path.join(top, "Kevin", "private"), path.join(top, "door"))
    fs.symlinkSync(
      path.join(top, "Kevin", "ask", "stamp.pdf"),
      path.join(top, "stamp.pdf"),
    )

    // The link itself is listed (it is in an open folder), never what is
    // behind it.
    expect(refusal(await call(id, "list_folder", { path: "door" }))).toMatch(
      /does not open/,
    )
    expect(
      refusal(await call(id, "get_file", { path: "door/sig.pdf" })),
    ).toMatch(/does not open/)
    expect(refusal(await call(id, "get_file", { path: "stamp.pdf" }))).toMatch(
      /asked about first/,
    )
  })

  it("saves an uploaded file through no link into a blocked or asking folder", async () => {
    const id = await levelled("plain")
    await db().apiToken.update({
      where: { id: tokenId },
      data: { shareFiles: true },
    })
    fs.mkdirSync(path.join(top, "Kevin", "ok"))
    fs.symlinkSync(path.join(top, "Kevin", "ok"), path.join(top, "fine"))
    fs.symlinkSync(path.join(top, "Kevin", "private"), path.join(top, "door"))
    fs.symlinkSync(path.join(top, "Kevin", "ask"), path.join(top, "hatch"))
    const before = filesUnder(path.join(top, "Kevin"))

    for (const folder of ["door", "door/new", "hatch", "fine"]) {
      const link = await createUploadLink(ctx, {
        tokenId,
        ...PUBLIC,
        purpose: "scans",
        destination: { storeId: id, storeName: "Scans", folder },
      })
      await uploadToPage(
        link.url.split("/").pop()!,
        (async function* () {
          yield Buffer.from("new")
        })(),
        { contentType: null, contentLength: null, name: "new.txt" },
      )
      const [done] = await deliverUploads(ctx, {
        ...PUBLIC,
        uploadLinkId: link.id,
      })

      expect(done, folder).toMatchObject(
        folder === "fine"
          ? { path: "Kevin/ok/new.txt" }
          : {
              error: expect.stringMatching(
                folder === "hatch" ? /asked about first/ : /does not open/,
              ),
            },
      )
    }

    expect(filesUnder(path.join(top, "Kevin")).sort()).toEqual(
      [...before, path.join(top, "Kevin", "ok", "new.txt")].sort(),
    )
    expect(fs.existsSync(path.join(top, "Kevin", "private", "new"))).toBe(false)
  })

  it("refuses a move out of a blocked folder and a delete that holds one", async () => {
    const id = await levelled("plain")

    expect(
      refusal(
        await call(id, "move", {
          from: "Kevin/private/sig.pdf",
          to: "sig.pdf",
        }),
      ),
    ).toMatch(/does not open/)
    expect(
      refusal(await call(id, "delete", { path: "Kevin", recursive: true })),
    ).toMatch(/does not open/)
    expect(
      refusal(await call(id, "move", { from: "Kevin", to: "Moved" })),
    ).toMatch(/does not open/)
    expect(fs.existsSync(path.join(top, "Kevin", "private", "sig.pdf"))).toBe(
      true,
    )
  })

  describe("on a server that ignores case", () => {
    beforeEach(async () => {
      await fake.close()
      fake = await startFakeSsh({
        authorizedKey: () => authorized,
        run: () => ({}),
        sftp: true,
        sftpIgnoresCase: true,
      })
    })

    it("holds a level under every spelling of the folder's name", async () => {
      const id = await levelled("plain")

      for (const [tool, args] of [
        ["delete", { path: "Kevin/Private", recursive: true }],
        ["delete", { path: "kevin", recursive: true }],
        ["delete", { path: "KEVIN/PRIVATE/sig.pdf" }],
        ["move", { from: "Kevin/PRIVATE", to: "mine" }],
        ["move", { from: "kevin", to: "mine" }],
        ["move", { from: "Kevin/notes.pdf", to: "kevin/Private/n.pdf" }],
        ["list_folder", { path: "kevin/Private" }],
        ["find_files", { path: "Kevin/Private", name: "*" }],
        ["get_file", { path: "Kevin/Private/sig.pdf" }],
        ["save_file", { path: "Kevin/Private/new.txt", text: "x" }],
        ["make_folder", { path: "Kevin/Private/sub" }],
      ] as const) {
        expect(
          refusal(await call(id, tool, args)),
          `${tool} ${JSON.stringify(args)}`,
        ).toMatch(/does not open/)
      }

      expect(
        refusal(await call(id, "get_file", { path: "Kevin/Ask/stamp.pdf" })),
      ).toMatch(/Kevin\/ask.* asked about first/)
      expect(fs.readdirSync(path.join(top, "Kevin", "private"))).toEqual([
        "sig.pdf",
      ])

      // What it holds is left out under another spelling of the folder too.
      const listed = data(await call(id, "list_folder", { path: "kevin" }))
      expect(
        (listed.entries as Array<{ name: string }>).map((entry) => entry.name),
      ).toEqual(["ask", "notes.pdf"])
    })

    it("leaves everything else reachable", async () => {
      const id = await levelled("plain")

      data(await call(id, "get_file", { path: "KEVIN/Notes.pdf" }))
      data(await call(id, "save_file", { path: "kevin/new.txt", text: "x" }))
      data(
        await call(id, "move", {
          from: "Kevin/new.txt",
          to: "Kevin/Other.txt",
        }),
      )
      data(await call(id, "delete", { path: "kevin/OTHER.txt" }))
      expect(fs.readdirSync(path.join(top, "Kevin")).sort()).toEqual([
        "ask",
        "notes.pdf",
        "private",
      ])
    })
  })

  it("keeps names that differ only in case apart where the server does", async () => {
    const id = await levelled("plain")
    fs.mkdirSync(path.join(top, "Kevin", "Private"))
    fs.writeFileSync(path.join(top, "Kevin", "Private", "open.txt"), "open")

    data(await call(id, "get_file", { path: "Kevin/Private/open.txt" }))
    data(await call(id, "delete", { path: "Kevin/Private", recursive: true }))
    expect(fs.existsSync(path.join(top, "Kevin", "private", "sig.pdf"))).toBe(
      true,
    )
  })

  it("reaches a folder that asks only with the owner's pass, and keeps where the file came from", async () => {
    const id = await levelled("plain")

    expect(
      refusal(await call(id, "get_file", { path: "Kevin/ask/stamp.pdf" })),
    ).toMatch(/asked about first/)
    // A pass for another folder is no pass for this one.
    expect(
      refusal(
        await passed(id, "get_file", { path: "Kevin/ask/stamp.pdf" }, [
          "Kevin",
        ]),
      ),
    ).toMatch(/asked about first/)

    const got = data(
      await passed(id, "get_file", { path: "Kevin/ask/stamp.pdf" }, [
        "Kevin/ask",
      ]),
    )
    const handle = (got.result as { $result: string }).$result
    // Read out, as the owner allowed; handed on, refused until asked.
    expect(
      (
        await openResult(ctx, { tokenId, id: handle }, new Date(), {
          as: "read",
        })
      )
        ?.bytes()
        .toString("latin1")
        .startsWith("%PDF"),
    ).toBe(true)
    expect(
      refusal(
        await call(id, "save_file", {
          path: "copy.pdf",
          file: { $result: handle },
        }),
      ),
    ).toMatch(/asked about first/)
    expect(fs.existsSync(path.join(top, "copy.pdf"))).toBe(false)

    // A blocked folder never opens, pass or not.
    expect(
      refusal(
        await passed(id, "get_file", { path: "Kevin/private/sig.pdf" }, [
          "Kevin/private",
        ]),
      ),
    ).toMatch(/does not open/)
  })

  it("holds in an encrypted folder too", async () => {
    const id = await addRoot({ mode: "encrypted" })
    data(
      await call(id, "make_folder", { path: "Kevin/private", parents: true }),
    )
    data(
      await call(id, "save_file", { path: "Kevin/private/a.txt", text: "x" }),
    )
    data(await call(id, "save_file", { path: "Kevin/b.txt", text: "y" }))
    await writeFolderLevel(ctx, {
      storeId: id,
      path: "Kevin/private",
      tokenId: null,
      access: "blocked",
    })

    const listed = data(await call(id, "list_folder", { path: "Kevin" }))
    expect(
      (listed.entries as Array<{ name: string }>).map((entry) => entry.name),
    ).toEqual(["b.txt"])
    expect(
      refusal(await call(id, "get_file", { path: "Kevin/private/a.txt" })),
    ).toMatch(/does not open/)
    expect(
      refusal(
        await call(id, "move", { from: "Kevin/private/a.txt", to: "a.txt" }),
      ),
    ).toMatch(/does not open/)
    const found = data(await call(id, "find_files", { name: "*.txt" }))
    expect(JSON.stringify(found)).not.toContain("a.txt")
  })
})

describe("the owner's file browser", () => {
  it("lists the folder and streams a file down", async () => {
    const id = await addRoot()
    fs.writeFileSync(path.join(top, "hello.txt"), "hello there")

    const listing = await withStorageFolder(ctx, id, PUBLIC, (folder) =>
      folder.list(""),
    )
    expect(listing.entries.map((entry) => entry.name)).toEqual(["hello.txt"])

    const download = await openStorageDownload(ctx, id, "hello.txt", PUBLIC)
    const chunks: Buffer[] = []
    for await (const chunk of download.stream) chunks.push(chunk as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe("hello there")
    expect(download).toMatchObject({ name: "hello.txt", size: 11 })

    await expect(
      openStorageDownload(ctx, id, "../private/secret.txt", PUBLIC),
    ).rejects.toThrow(/leave out \.\./)
  })
})
