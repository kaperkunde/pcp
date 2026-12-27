import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken, updateApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import { decidePermission, getPermissionView } from "../permissions"
import { appendRequestLog } from "../request-log"
import { scratchDatabase } from "../test-db"
import { entryCall } from "../test-handles"
import { setServerToolAccess } from "../tool-access"
import { keepBytes, openResult } from "../tool-results"
import { setupVault } from "../vault"
import {
  decideCallFolders,
  FOLDER_NOT_OPEN,
  folderLevelFor,
  levelAt,
  listFolderLevels,
  loadStoreLevels,
  passCovers,
  writeFolderLevel,
  type StoreLevels,
} from "./folder-levels"
import { ensureOwnStore } from "./roots"

// Levels per folder in a store (#238), through the gateway as an
// assistant's calls go: PCP's own store (encrypted, in the data folder).
// storage.test.ts holds the same against a storage folder over SFTP.

vi.mock("../request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

const PUBLIC_URL = "http://localhost:3000"
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 1, 255])])

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string
let token: string
let otherId: string
let client: Client | null
let store: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId, token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  }))
  ;({ id: otherId } = await createApiToken(ctx, {
    name: "Other",
    allowAllServers: true,
  }))
  store = await ensureOwnStore(ctx)
  await setServerToolAccess(ctx, tokenId, store, "allowed")
  client = null
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

async function connect(): Promise<Client> {
  if (client) return client

  const scope: GatewayScope = {
    ...(await resolveApiToken(token))!,
    publicUrl: PUBLIC_URL,
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

type Answer = Awaited<ReturnType<Client["callTool"]>>

function textOf(result: Answer): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("\n")
}

async function call(name: string, args: Record<string, unknown>) {
  return (await connect()).callTool(entryCall(name, args))
}

function ok(result: Answer): Record<string, unknown> {
  expect(result.isError, textOf(result)).toBeFalsy()
  return JSON.parse(textOf(result)) as Record<string, unknown>
}

/** A file in PCP's own store, saved while no folder has a level. */
async function seed(path: string, bytes: Buffer = PDF) {
  const kept = await keepBytes(ctx, {
    tokenId,
    serverId: null,
    toolName: "seed",
    bytes,
    mediaType: "application/pdf",
    name: path.split("/").at(-1)!,
  })
  const folder = path.split("/").slice(0, -1).join("/")

  if (folder) {
    ok(await call("make_folder", { path: folder, parents: true }))
  }
  ok(await call("save_file", { path, file: { $result: kept.id } }))
}

async function pending() {
  return db().permissionRequest.findMany({
    where: { status: "pending" },
    orderBy: { createdAt: "asc" },
  })
}

function levels(entries: Record<string, "allowed" | "ask" | "blocked">) {
  return new Map(Object.entries(entries)) as StoreLevels
}

describe("a folder's level", () => {
  it("is the nearest folder's with one, the folders under it following", () => {
    const set = levels({
      Kevin: "ask",
      "Kevin/private": "blocked",
      "Kevin/private/open": "allowed",
    })

    expect(levelAt(set, [])).toEqual({ access: "allowed", at: null })
    expect(levelAt(set, ["Kevin"])).toEqual({ access: "ask", at: "Kevin" })
    expect(levelAt(set, ["Kevin", "notes", "a.txt"])).toEqual({
      access: "ask",
      at: "Kevin",
    })
    expect(levelAt(set, ["Kevin", "private", "deep", "x.pdf"])).toEqual({
      access: "blocked",
      at: "Kevin/private",
    })
    expect(levelAt(set, ["Kevin", "private", "open", "x.pdf"])).toEqual({
      access: "allowed",
      at: "Kevin/private/open",
    })
  })

  it("matches names case and all, once normalised", () => {
    const set = levels({ "Café/privé": "blocked" })
    const decomposed = "Cafe\u0301/prive\u0301/a.txt".split("/")

    expect(levelAt(set, decomposed).access).toBe("blocked")
    expect(levelAt(set, ["café", "privé"]).access).toBe("allowed")
  })

  it("is the token's own where it has one, else the one for all tokens", async () => {
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "/Kevin/private/",
      tokenId: null,
      access: "blocked",
    })
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: "ask",
    })

    expect(
      (await loadStoreLevels(ctx, tokenId, store)).get("Kevin/private"),
    ).toBe("ask")
    expect(
      (await loadStoreLevels(ctx, otherId, store)).get("Kevin/private"),
    ).toBe("blocked")

    const views = await listFolderLevels(ctx, { storeId: store })
    expect(folderLevelFor(views, store, tokenId, "Kevin/private/a")).toEqual({
      access: "ask",
      at: "Kevin/private",
      own: true,
    })
    expect(folderLevelFor(views, store, null, "Kevin/private/a")).toEqual({
      access: "blocked",
      at: "Kevin/private",
      own: false,
    })

    // The path is sealed, never in the clear.
    const rows = await db().folderLevel.findMany()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(Buffer.from(row.sealed).toString("latin1")).not.toContain("Kevin")
      expect(row.pathKey).not.toContain("Kevin")
    }

    // Cleared, the folder takes the level above it again.
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: null,
    })
    expect(
      (await loadStoreLevels(ctx, tokenId, store)).get("Kevin/private"),
    ).toBe("blocked")
  })

  it("is set only on a store of the vault, for a token of the vault", async () => {
    await expect(
      writeFolderLevel(ctx, {
        storeId: "nope",
        path: "a",
        tokenId: null,
        access: "ask",
      }),
    ).rejects.toThrow(/store/)
    await expect(
      writeFolderLevel(ctx, {
        storeId: store,
        path: "a/../b",
        tokenId: null,
        access: "ask",
      }),
    ).rejects.toThrow()
  })
})

describe("a blocked folder", () => {
  beforeEach(async () => {
    await seed("Kevin/private/signature.pdf")
    await seed("Kevin/notes.pdf")
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId: null,
      access: "blocked",
    })
  })

  it("is left out of listings and finds, never named", async () => {
    const listed = ok(await call("list_folder", { path: "Kevin" }))
    expect(JSON.stringify(listed)).not.toContain("private")
    expect(listed.entries).toEqual([
      expect.objectContaining({ name: "notes.pdf" }),
    ])

    const found = ok(await call("find_files", { name: "*.pdf" }))
    expect(JSON.stringify(found)).not.toContain("signature")
    expect(JSON.stringify(found)).not.toContain("private")
  })

  it("refuses every tool that names a path in it, the same whether it is there or not", async () => {
    for (const [tool, args] of [
      ["get_file", { path: "Kevin/private/signature.pdf" }],
      ["get_file", { path: "Kevin/private/not-there.pdf" }],
      ["list_folder", { path: "Kevin/private" }],
      ["save_file", { path: "Kevin/private/new.txt", text: "x" }],
      ["make_folder", { path: "Kevin/private/sub" }],
      ["delete", { path: "Kevin/private/signature.pdf" }],
    ] as const) {
      const refused = await call(tool, args)
      expect(refused.isError, `${tool} ${JSON.stringify(args)}`).toBe(true)
      expect(textOf(refused)).toMatch(/PCP does not open .* for this token/)
    }

    expect(await pending()).toEqual([])
  })

  it("says why in the request log without the path, wherever a tool names one", async () => {
    await client?.close()
    client = null
    await updateApiToken(ctx, tokenId, {
      name: "Claude",
      allowAllServers: true,
      shareFiles: true,
    })

    for (const [tool, args] of [
      ["get_file", { path: "Kevin/private/signature.pdf" }],
      ["move", { from: "Kevin/private/signature.pdf", to: "Kevin/mine.pdf" }],
      ["move", { from: "Kevin/notes.pdf", to: "Kevin/private/notes.pdf" }],
      ["create_upload_link", { purpose: "Scans", folder: "Kevin/private" }],
      ["generate_image", { prompt: "A cat", folder: "Kevin/private" }],
    ] as const) {
      vi.mocked(appendRequestLog).mockClear()
      const refused = await call(tool, args)

      // The assistant is still told which path.
      expect(textOf(refused), tool).toContain("Kevin/private")
      expect(appendRequestLog, tool).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tool, ok: false, error: FOLDER_NOT_OPEN }),
      )
      expect(
        JSON.stringify(vi.mocked(appendRequestLog).mock.calls),
        tool,
      ).not.toContain("Kevin")
    }
  })

  it("refuses a move out of it, and a move or delete of a folder that holds it", async () => {
    for (const [tool, args] of [
      ["move", { from: "Kevin/private/signature.pdf", to: "Kevin/mine.pdf" }],
      ["move", { from: "Kevin", to: "Elsewhere" }],
      ["move", { from: "Kevin/notes.pdf", to: "Kevin/private/notes.pdf" }],
      ["delete", { path: "Kevin", recursive: true }],
    ] as const) {
      const refused = await call(tool, args)
      expect(refused.isError, `${tool} ${JSON.stringify(args)}`).toBe(true)
    }

    // Everything is where it was.
    const views = ok(await call("list_folder", { path: "Kevin" }))
    expect(views.entries).toEqual([
      expect.objectContaining({ name: "notes.pdf" }),
    ])
    expect(await db().storageEntry.count({ where: { folder: false } })).toBe(2)
  })

  it("is the token's own to lift: another token's level stays", async () => {
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: "allowed",
    })

    const got = ok(
      await call("get_file", { path: "Kevin/private/signature.pdf" }),
    )
    expect(got).toMatchObject({ name: "signature.pdf" })
    expect(
      (await loadStoreLevels(ctx, otherId, store)).get("Kevin/private"),
    ).toBe("blocked")
  })

  it("refuses a kept file from it, in any call and to any reader", async () => {
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId: null,
      access: null,
    })
    const got = ok(
      await call("get_file", { path: "Kevin/private/signature.pdf" }),
    )
    const id = (got.result as { $result: string }).$result
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId: null,
      access: "blocked",
    })

    const handed = await call("save_file", {
      path: "Kevin/copy.pdf",
      file: { $result: id },
    })
    expect(handed.isError).toBe(true)
    expect(textOf(handed)).toMatch(/blocked/)
    expect(await pending()).toEqual([])

    await expect(openResult(ctx, { tokenId, id })).rejects.toThrow(/blocked/)
    await expect(
      openResult(ctx, { tokenId, id }, new Date(), { as: "read" }),
    ).rejects.toThrow(/blocked/)
    // The owner's own page still opens it.
    expect(
      (
        await openResult(ctx, { tokenId, id }, new Date(), { as: "owner" })
      )?.bytes(),
    ).toEqual(PDF)
  })
})

describe("a folder that asks", () => {
  beforeEach(async () => {
    await seed("Kevin/private/signature.pdf")
    await seed("Kevin/private/deep/stamp.pdf")
    await seed("Kevin/notes.pdf")
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: "ask",
    })
  })

  it("is listed by name, but a find does not look inside it, and says so", async () => {
    const listed = ok(await call("list_folder", { path: "Kevin" }))
    expect(JSON.stringify(listed)).toContain("private")

    const found = ok(await call("find_files", { name: "*.pdf" }))
    expect(JSON.stringify(found)).not.toContain("signature")
    expect(JSON.stringify(found)).not.toContain("stamp")
    expect(found.not_searched).toEqual(["Kevin/private"])
  })

  it("asks the owner, naming the store and folder, and Allow once covers only that call", async () => {
    const asked = await call("get_file", {
      path: "Kevin/private/deep/stamp.pdf",
    })
    expect(textOf(asked)).toMatch(/Not done yet/)
    // The assistant is not told which folder or why.
    expect(textOf(asked)).not.toMatch(/asked to be asked/)

    const [request] = await pending()
    const view = await getPermissionView(ctx, request!.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.ownerOnly.join("\n")).toMatch(
      /Kevin\/private of PCP files|Kevin\/private of pcp/i,
    )
    expect(view!.decisions.map((decision) => decision.value)).toEqual(
      expect.arrayContaining(["allow_once", "always", "block"]),
    )
    expect(view!.decisions.map((decision) => decision.value)).not.toContain(
      "allow_for",
    )

    const ran = await decidePermission(ctx, request!.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      tokenId,
    })
    expect(ran.isError, JSON.stringify(ran)).toBeFalsy()
    const kept = await db().toolResult.findFirst({
      where: { tokenId, origin: { not: null } },
      orderBy: { createdAt: "desc" },
    })
    expect(kept?.origin).not.toBeNull()

    // The owner allowed this copy to be read out; used in another call, it
    // asks again.
    expect(
      (
        await openResult(ctx, { tokenId, id: kept!.id }, new Date(), {
          as: "read",
        })
      )?.bytes(),
    ).toEqual(PDF)
    await expect(openResult(ctx, { tokenId, id: kept!.id })).rejects.toThrow(
      /asked about first/,
    )

    // The next call asks again: no level was written.
    expect(
      textOf(await call("get_file", { path: "Kevin/private/signature.pdf" })),
    ).toMatch(/Not done yet/)
    expect(
      (await loadStoreLevels(ctx, tokenId, store)).get("Kevin/private"),
    ).toBe("ask")
  })

  it("asks again when a kept file from it is handed to another tool", async () => {
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: null,
    })
    const got = ok(
      await call("get_file", { path: "Kevin/private/signature.pdf" }),
    )
    const id = (got.result as { $result: string }).$result
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId,
      access: "ask",
    })

    const handed = await call("save_file", {
      path: "Kevin/copy.pdf",
      file: { $result: id },
    })
    expect(textOf(handed)).toMatch(/Not done yet/)
    const [request] = await pending()
    const view = await getPermissionView(ctx, request!.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.ownerOnly.join("\n")).toMatch(/signature\.pdf/)
    expect(view!.ownerOnly.join("\n")).toMatch(/Kevin\/private/)
    // Named, never shown: the page names the file, not its content.
    expect(JSON.stringify(view)).not.toContain("%PDF")

    // Nothing ran yet.
    expect(
      JSON.stringify(ok(await call("list_folder", { path: "Kevin" }))),
    ).not.toContain("copy.pdf")

    const ran = await decidePermission(ctx, request!.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      tokenId,
    })
    expect(ran.isError, JSON.stringify(ran)).toBeFalsy()
    expect(
      JSON.stringify(ok(await call("list_folder", { path: "Kevin" }))),
    ).toContain("copy.pdf")
  })

  it("asks about a move out of it, as touching both places", async () => {
    const asked = await call("move", {
      from: "Kevin/private/signature.pdf",
      to: "Kevin/signature.pdf",
    })
    expect(textOf(asked)).toMatch(/Not done yet/)
    expect(await pending()).toHaveLength(1)
    const listed = ok(await call("list_folder", { path: "Kevin" }))
    expect(JSON.stringify(listed)).not.toContain("signature.pdf")
  })

  it("Always allow writes the token's own level on the folder, never the tool's", async () => {
    await call("get_file", { path: "Kevin/private/signature.pdf" })
    const [request] = await pending()

    await decidePermission(ctx, request!.id, "always", {
      publicUrl: PUBLIC_URL,
      tokenId,
    })

    expect(
      (await loadStoreLevels(ctx, tokenId, store)).get("Kevin/private"),
    ).toBe("allowed")
    expect(
      (await loadStoreLevels(ctx, otherId, store)).get("Kevin/private"),
    ).toBeUndefined()
    ok(await call("get_file", { path: "Kevin/private/deep/stamp.pdf" }))
  })

  it("Block writes the token's own level blocked", async () => {
    await call("get_file", { path: "Kevin/private/signature.pdf" })
    const [request] = await pending()

    await decidePermission(ctx, request!.id, "block", {
      publicUrl: PUBLIC_URL,
      tokenId,
    })

    expect(
      (await loadStoreLevels(ctx, tokenId, store)).get("Kevin/private"),
    ).toBe("blocked")
    expect(
      textOf(await call("get_file", { path: "Kevin/private/signature.pdf" })),
    ).toMatch(/does not open/)
  })
})

describe("the decision for any tool's call", () => {
  it("follows a kept file's origin, and a pass covers only what the owner was shown", async () => {
    await seed("Kevin/private/signature.pdf")
    const got = ok(
      await call("get_file", { path: "Kevin/private/signature.pdf" }),
    )
    const id = (got.result as { $result: string }).$result
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin",
      tokenId: null,
      access: "ask",
    })
    const mail = { id: "mail", name: "Mail", kind: "jmap" }

    const decided = await decideCallFolders(ctx, tokenId, mail, "send_email", {
      attachments: [{ $result: id }],
    })
    expect(decided).toMatchObject({
      access: "ask",
      places: [
        expect.objectContaining({
          folder: "Kevin",
          result: id,
          file: "signature.pdf",
        }),
      ],
    })
    expect(
      passCovers({ folders: new Set(), results: new Set([id]) }, decided),
    ).toBe(true)
    expect(
      passCovers({ folders: new Set(), results: new Set(["other"]) }, decided),
    ).toBe(false)

    // A placeholder it would put back counts the same.
    expect(
      (await decideCallFolders(ctx, tokenId, mail, "send_email", {}, [id]))
        .access,
    ).toBe("ask")
    // Another token's results are not this token's.
    expect(
      (
        await decideCallFolders(ctx, otherId, mail, "send_email", {
          attachments: [{ $result: id }],
        })
      ).access,
    ).toBe("allowed")
  })
})
