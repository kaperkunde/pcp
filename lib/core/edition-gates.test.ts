import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { findBrowserServer, createBrowserServer } from "./browser/server"
import { updateBrowserServer } from "./browser/server"
import { installChromium } from "./browser/install"
import { ensureBrowser } from "./browser/runtime"
import { previewSignInImport } from "./browser/sign-in-import"
import { solverAvailable } from "./browser/solve"
import { catalogueNamed, pluginEntry } from "./capabilities/catalogue"
import { sandboxSocketPath } from "./code/sandbox"
import type { VaultContext } from "./context"
import { dataDir } from "./data-dir"
import { db } from "./db"
import { buildGatewayServer, type GatewayScope } from "./gateway"
import { loadGatewayServers } from "./gateway-servers"
import { currentTemplate } from "./instructions-defaults"
import { listPages, openPage, publishPage } from "./pages/pages"
import { decidePermission } from "./permissions"
import { openStoreLink, shareStoreFile } from "./store-links"
import { listServers } from "./servers"
import { ensureOwnStore } from "./storage/roots"
import { callStorageTool, loadStorageRoot } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import { entryCall, withCallHandle } from "./test-handles"
import { writeInstallSignal } from "./updates/host-signal"
import { installHost, installNewest } from "./updates/install"
import { checkNow, startUpdates, updateTimerActive } from "./updates/runtime"
import { versionReport } from "./updates/tools"
import { setupVault } from "./vault"
import { writeToolAccess } from "./tool-access"

// What a hosted PCP does not have (lib/core/edition.ts), refused where it
// runs: every gated tool and function under PCP_EDITION=hosted answers
// not_in_edition, and search, the catalogue and the instructions do not
// offer it. The vault is set up self-hosted first, as a restored one is,
// so its rows are there and stay inert.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let scope: GatewayScope
let client: Client | null = null
let storeId: string
let browserId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  storeId = await ensureOwnStore(ctx)
  browserId = (await createBrowserServer(ctx)).id
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
    manageWrappers: true,
    manageEndpoints: true,
    shareFiles: true,
    webFetch: true,
  })
  scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
})

afterEach(async () => {
  await client?.close()
  client = null
  await cleanup()
  vi.unstubAllEnvs()
})

function hosted() {
  vi.stubEnv("PCP_EDITION", "hosted")
}

async function connect() {
  await client?.close()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const connected = await connect()
  const result = await connected.callTool(
    entryCall(
      name,
      "server" in args ? await withCallHandle(connected, args) : args,
    ),
  )

  return {
    text: (result.content as Array<{ type: string; text?: string }>)
      .map((part) => part.text ?? "")
      .join(""),
    code: (result._meta?.["gg.pcp/error"] as { code?: string } | undefined)
      ?.code,
  }
}

const FLOW = {
  name: "Chat",
  description: "The chat thread.",
  tools: [
    {
      name: "read_thread",
      description: "Reads the thread.",
      input_schema: { type: "object", properties: {} },
      program: `return await pcp.call("browser", "tabs", { action: "list" })`,
      calls: ["browser/tabs"],
    },
  ],
}

/** A browser flow approved while there was a browser. */
async function approvedFlow() {
  const asked = await call("create_wrapper", FLOW)
  expect(asked.text).toContain("Not done yet")
  const row = await db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })
  await decidePermission(ctx, row.id, "allow_once", { publicUrl: PUBLIC_URL })
}

describe("the browser", () => {
  it("is refused wherever it would run", async () => {
    hosted()

    for (const run of [
      () => createBrowserServer(ctx),
      () => updateBrowserServer(ctx, { name: "B", description: "" }),
      () => ensureBrowser(ctx),
      async () => installChromium({ dataDir: dataDir() }),
      () => previewSignInImport(ctx, "{}", { publicUrl: PUBLIC_URL }),
    ]) {
      await expect(run()).rejects.toMatchObject({ feature: "browser" })
    }
    await expect(findBrowserServer(ctx)).resolves.toBeNull()
    await expect(solverAvailable(ctx)).resolves.toBe(false)
  })

  it("leaves a restored vault's browser inert and unshown", async () => {
    hosted()

    const servers = await loadGatewayServers(scope)
    expect(servers.map((server) => server.kind)).not.toContain("browser")
    expect((await listServers(ctx)).map((s) => s.id)).not.toContain(browserId)
    // The row itself stays, for the way back.
    await expect(
      db().mcpServer.count({ where: { id: browserId } }),
    ).resolves.toBe(1)
    expect(
      (await call("search", { query: "open a web page" })).text,
    ).not.toMatch(/browser\/(navigate|tabs)|Set up the browser/)
  })

  it("refuses a browser flow at create and at run", async () => {
    await approvedFlow()
    hosted()

    const created = await call("create_wrapper", { ...FLOW, name: "Other" })
    expect(created.code).toBe("not_in_edition")

    const found = await call("search", { query: "read the chat thread" })
    expect(found.text).not.toContain("chat/read_thread")

    const ran = await call("execute_destructive", {
      server: "chat",
      tool: "read_thread",
      arguments: {},
    })
    expect(ran.code).toBe("not_in_edition")
  })

  it("is not offered in the catalogue or the suggested instructions", () => {
    hosted()

    expect(catalogueNamed("open a web page in a browser")).toEqual([])
    expect(currentTemplate().text).not.toContain("or browser")
  })

  it("is refused in request_secret's browser parts only", async () => {
    hosted()

    for (const args of [
      { name: "A", purpose: "p", origins: ["https://example.com"] },
      {
        name: "B",
        purpose: "p",
        kind: "totp",
        origins: ["https://example.com"],
      },
    ]) {
      expect((await call("request_secret", args)).code).toBe("not_in_edition")
    }
    expect(
      (await call("request_secret", { name: "C", purpose: "p" })).text,
    ).toContain("Not done yet")
  })

  it("keeps PCP's proposals of its settings out", async () => {
    hosted()

    const asked = await call("propose_settings_change", {
      changes: { browser_time_zone: "Europe/Amsterdam" },
      note: "n",
    })
    expect(asked.code).toBe("not_in_edition")
    const read = await call("get_settings")
    expect(read.text).toContain("does not offer the browser")
  })
})

describe("published pages and sharing with others", () => {
  it("are refused by the tools that make links", async () => {
    hosted()

    for (const [name, args] of [
      ["publish_page", { path: "index.html" }],
      ["share_file", { path: "a.txt" }],
      ["list_pages", {}],
    ] as const) {
      const made = await call(name, args)
      expect(made.code, name).toBe("not_in_edition")
      expect(
        (await call("search", { query: name.replace("_", " ") })).text,
      ).not.toContain(`pcp/${name}`)
    }
  })

  it("are refused on the store's own tools and in the core", async () => {
    hosted()
    const loaded = await loadStorageRoot(ctx, storeId)

    for (const name of ["publish_page", "share_file"]) {
      const result = await callStorageTool(
        ctx,
        loaded,
        name,
        { path: "a" },
        {
          connect: null as never,
          publicUrl: PUBLIC_URL,
          tokenId: scope.tokenId,
        },
      )
      expect(result._meta?.["gg.pcp/error"], name).toMatchObject({
        code: "not_in_edition",
      })
    }

    await expect(
      publishPage(ctx, {} as Parameters<typeof publishPage>[1]),
    ).rejects.toMatchObject({ feature: "publishedPages" })
    await expect(
      shareStoreFile(ctx, {} as Parameters<typeof shareStoreFile>[1]),
    ).rejects.toMatchObject({ feature: "fileSharing" })
    await expect(openPage("x")).resolves.toBeNull()
    await expect(listPages(ctx)).resolves.toEqual([])
  })

  it("serves nothing of a store link made before", async () => {
    for (const tool of ["save_file", "share_file"]) {
      await writeToolAccess(ctx, scope.tokenId, storeId, tool, "allowed")
    }
    await call("execute_destructive", {
      tool: "save_file",
      arguments: { path: "a.txt", text: "hello" },
    })
    const shared = await call("share_file", { path: "a.txt" })
    expect(shared.text).toContain("/api/files/")
    const secret = /\/api\/files\/([A-Za-z0-9_-]+)/.exec(shared.text)![1]!
    await expect(openStoreLink(secret, null)).resolves.toMatchObject({
      ok: true,
    })
    hosted()

    await expect(openStoreLink(secret, null)).resolves.toMatchObject({
      ok: false,
      status: 404,
    })
  })

  it("keeps the links to the assistant's own computer", async () => {
    hosted()

    const link = await call("create_upload_link", { purpose: "a receipt" })
    expect(link.code).toBeUndefined()
    expect(link.text).toContain("/upload/")
  })
})

describe("updates and the sandbox", () => {
  it("are refused", async () => {
    hosted()

    expect((await call("update_pcp")).code).toBe("not_in_edition")
    expect((await call("search", { query: "update pcp" })).text).not.toContain(
      "pcp/update_pcp",
    )
    await expect(async () => checkNow()).rejects.toMatchObject({
      feature: "updates",
    })
    await expect(installNewest(installHost())).rejects.toMatchObject({
      feature: "updates",
    })
    await expect(
      writeInstallSignal({ id: "x", at: new Date().toISOString() }),
    ).rejects.toMatchObject({ feature: "updates" })
    await startUpdates()
    expect(updateTimerActive()).toBe(false)
  })

  it("keeps get_version, which says pcp.gg updates it", async () => {
    hosted()

    const version = await call("get_version")
    expect(version.text).toContain("hosted by pcp.gg, which updates it")
    await expect(versionReport()).resolves.toMatchObject({
      can_update_itself: false,
      latest: null,
    })
  })

  it("never listens for the sandbox", () => {
    vi.stubEnv("PCP_SANDBOX_SOCKET", "/run/pcp-sandbox/pcp.sock")
    expect(sandboxSocketPath()).not.toBeNull()
    hosted()
    expect(sandboxSocketPath()).toBeNull()
  })
})

describe("self-hosted", () => {
  it("offers all of it", async () => {
    expect(catalogueNamed("open a web page in a browser")).not.toEqual([])
    expect(pluginEntry("pdf_edit")).not.toBeNull()
    expect(
      (await call("search", { query: "publish a web page" })).text,
    ).toContain("publish_page")
  })
})
