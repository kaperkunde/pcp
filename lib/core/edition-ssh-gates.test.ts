import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { catalogueNamed } from "./capabilities/catalogue"
import type { VaultContext } from "./context"
import { db } from "./db"
import { checkExit } from "./exits/use"
import { createSshExit, listExits } from "./exits/exits"
import { buildGatewayServer, type GatewayScope } from "./gateway"
import { loadGatewayServers } from "./gateway-servers"
import { currentTemplate } from "./instructions-defaults"
import { getServer, listServers } from "./servers"
import { reconcileServicesWith } from "./services/services"
import { closeAllSshConnections } from "./ssh/client"
import { startFakeSsh, type FakeSsh } from "./ssh/fake-server"
import { createSshServer } from "./ssh/hosts"
import { createStorageRoot, listStores } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { callServerTool, openExit, syncServerTools } from "./upstream"
import { setupVault } from "./vault"

// PCP_FEATURES can turn SSH servers and services off on a hosted PCP
// (lib/core/edition.ts). What a vault already holds of them stays in it,
// refused where it would run and offered nowhere.

const PUBLIC_URL = "http://localhost:3000"
const OWNER = { publicUrl: PUBLIC_URL, byOwner: true }

let cleanup: () => Promise<void>
let ctx: VaultContext
let fake: FakeSsh
let scope: GatewayScope
let client: Client | null = null
let sshId: string
let storageId: string
let serviceId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  let authorized: string | null = null
  fake = await startFakeSsh({
    authorizedKey: () => authorized,
    run: () => ({}),
    sftp: true,
  })
  const addHost = async (name: string) => {
    const { id } = await createSshServer(ctx, {
      name,
      host: "127.0.0.1",
      port: fake.port,
      username: "deploy",
    })
    authorized = (await getServer(ctx, id)).sshPublicKey
    await syncServerTools(ctx, await getServer(ctx, id), OWNER)
    return id
  }
  sshId = await addHost("Home box")
  storageId = (
    await createStorageRoot(ctx, sshId, {
      name: "Scans",
      path: "/tmp",
      writeAs: "",
      umask: "002",
      readOnly: false,
      mode: "plain",
    })
  ).id
  // A service's row, as a restored vault holds it.
  serviceId = await addHost("Printer service")
  await db().mcpServer.update({
    where: { id: serviceId },
    data: { kind: "service" },
  })
  await createSshExit(ctx, { serverId: sshId, name: "home" })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
    manageWrappers: true,
    manageEndpoints: true,
  })
  scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
})

afterEach(async () => {
  await client?.close()
  client = null
  closeAllSshConnections()
  await fake.close()
  await cleanup()
  vi.unstubAllEnvs()
})

function without(features: string) {
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_FEATURES", features)
}

async function call(name: string, args: Record<string, unknown>) {
  await client?.close()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  const result = await client.callTool(entryCall(name, args))

  return {
    text: (result.content as Array<{ type: string; text?: string }>)
      .map((part) => part.text ?? "")
      .join(""),
    code: (result._meta?.["gg.pcp/error"] as { code?: string } | undefined)
      ?.code,
  }
}

async function run(id: string, tool: string, args: Record<string, unknown>) {
  const result = await callServerTool(
    ctx,
    await getServer(ctx, id),
    tool,
    args,
    { publicUrl: PUBLIC_URL, tokenId: scope.tokenId },
  )

  return (result._meta?.["gg.pcp/error"] as { code?: string } | undefined)?.code
}

const SERVICE_PROPOSAL = {
  kind: "service",
  name: "Printer",
  description: "The printer.",
}

const WRAPPER = {
  name: "Disk",
  description: "The disk.",
  tools: [
    {
      name: "df",
      description: "How full the disk is.",
      input_schema: { type: "object", properties: {} },
      program: `return await pcp.call("home-box", "run_command", { command: "df" })`,
      calls: ["home-box/run_command"],
    },
  ],
}

async function offered() {
  return {
    gateway: (await loadGatewayServers(scope)).map((server) => server.id),
    owner: (await listServers(ctx)).map((server) => server.id),
    stores: (await listStores(ctx)).map((store) => store.id),
  }
}

describe("with ssh=off", () => {
  it("refuses SSH servers, their folders and services where they run", async () => {
    without("ssh=off")

    await expect(run(sshId, "run_command", { command: "id" })).resolves.toBe(
      "not_in_edition",
    )
    await expect(run(storageId, "list_folder", {})).resolves.toBe(
      "not_in_edition",
    )
    await expect(run(serviceId, "status", {})).resolves.toBe("not_in_edition")

    for (const id of [sshId, storageId, serviceId]) {
      await expect(
        syncServerTools(ctx, await getServer(ctx, id), OWNER),
      ).rejects.toMatchObject({ feature: "ssh" })
    }
  })

  it("adds no server, folder or exit, and opens none", async () => {
    const [exit] = await listExits(ctx)
    without("ssh=off")

    await expect(
      createSshServer(ctx, {} as Parameters<typeof createSshServer>[1]),
    ).rejects.toMatchObject({ feature: "ssh" })
    await expect(
      createStorageRoot(
        ctx,
        sshId,
        {} as Parameters<typeof createStorageRoot>[2],
      ),
    ).rejects.toMatchObject({ feature: "ssh" })
    await expect(
      createSshExit(ctx, { serverId: sshId, name: "two" }),
    ).rejects.toMatchObject({ feature: "ssh" })
    await expect(
      openExit(ctx, exit!, { publicUrl: PUBLIC_URL }),
    ).rejects.toMatchObject({ feature: "ssh" })
    await expect(checkExit(ctx, scope.tokenId, "home")).resolves.toMatchObject({
      kind: "refused",
      message: expect.stringContaining("SSH servers"),
    })
    await expect(listExits(ctx)).resolves.toEqual([])
    await expect(
      reconcileServicesWith(ctx, async () => null),
    ).resolves.toMatchObject({ skipped: "off" })
  })

  it("offers none of them", async () => {
    without("ssh=off")

    const seen = await offered()
    for (const id of [sshId, storageId, serviceId]) {
      expect(seen.gateway).not.toContain(id)
      expect(seen.owner).not.toContain(id)
      expect(seen.stores).not.toContain(id)
    }
    expect(catalogueNamed("set up an ssh server")).toEqual([])
    expect(currentTemplate().text).not.toContain("propose it as a service")
    expect(
      (await call("search", { query: "run a command" })).text,
    ).not.toContain("home-box/run_command")
    expect((await call("register_server", SERVICE_PROPOSAL)).code).toBe(
      "not_in_edition",
    )
    expect((await call("create_wrapper", WRAPPER)).code).toBe("not_in_edition")
    // The rows stay, for the way back.
    await expect(
      db().mcpServer.count({
        where: { id: { in: [sshId, storageId, serviceId] } },
      }),
    ).resolves.toBe(3)
  })
})

describe("with services=off", () => {
  it("keeps SSH servers and refuses services", async () => {
    without("services=off")

    await expect(run(serviceId, "status", {})).resolves.toBe("not_in_edition")
    await expect(
      syncServerTools(ctx, await getServer(ctx, serviceId), OWNER),
    ).rejects.toMatchObject({ feature: "services" })

    const seen = await offered()
    expect(seen.gateway).toContain(sshId)
    expect(seen.gateway).toContain(storageId)
    expect(seen.gateway).not.toContain(serviceId)
    expect(seen.owner).not.toContain(serviceId)
    expect(currentTemplate().text).not.toContain("propose it as a service")
    expect((await call("register_server", SERVICE_PROPOSAL)).code).toBe(
      "not_in_edition",
    )
    await expect(
      reconcileServicesWith(ctx, async () => null),
    ).resolves.toMatchObject({ skipped: "off" })
  })
})

describe("with both on", () => {
  it("offers all of it", async () => {
    const seen = await offered()

    for (const id of [sshId, storageId, serviceId]) {
      expect(seen.gateway).toContain(id)
      expect(seen.owner).toContain(id)
    }
    expect(catalogueNamed("set up an ssh server")).not.toEqual([])
    expect(currentTemplate().text).toContain("propose it as a service")
  })
})
