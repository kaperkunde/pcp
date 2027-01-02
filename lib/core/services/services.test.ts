import { openRequestTool } from "../level-names"
import { ensureSealed, forgetSealedVaults } from "../sealing/convert"
import { openServiceOwn } from "./own-values"
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { openServiceSpec } from "../spec-rows"
import { writeServer } from "../server-meta"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import type { AddressInfo } from "node:net"
import path from "node:path"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { exportVault, readExport, restoreExport } from "../backup"
import type { VaultContext } from "../context"
import { db } from "../db"
import { downloadSpec } from "../endpoints"
import {
  createGeneratedSecret,
  createSecret,
  generatedSecretName,
  deleteSecret,
  readSecretValue,
  updateSecret,
} from "../secrets"
import { secretUses } from "../secret-uses"
import { deleteServer, getServer, updateServer } from "../servers"
import { startFakeSsh, type FakeSsh } from "../ssh/fake-server"
import { createSshServer, forgetSshHostKey } from "../ssh/hosts"
import { scratchDatabase } from "../test-db"
import { closeAllSshConnections } from "../ssh/client"
import {
  embeddingProvider,
  callServerTool,
  changeService,
  giveServiceAccess,
  publishService,
  takeServiceAccess,
  unpublishService,
  checkServiceImage,
  launchService,
  readServiceLogs,
  relaunchService,
  readServiceStatus,
  reconcileServices,
  recreateService,
  removeService,
  restartServicesUsingSecret,
  runServiceAction,
  setServiceFolders,
  setServiceMcpAuth,
  serviceStateLine,
  syncServerTools,
  updateService,
  webSearchProvider,
  autoUpdateService,
  autoUpdateServices,
  pauseAutoUpdates,
  runHeldImage,
  setAutoUpdates,
} from "../upstream"
import {
  applyServiceAuto,
  changeLog,
  prepareServiceAuto,
  updateNotices,
} from "./auto-updates"
import { setupVault } from "../vault"
import { checkWebSearchConfig } from "../websearch/config"
import { requestSearch } from "../websearch/request"
import { forgetSearches, runWebSearch } from "../websearch/search"
import {
  forgetResourceLimits,
  getResourceConfig,
  useResourceConfig,
} from "../resources/state"
import { keepBytes, resultKeepers, resultOpener } from "../tool-results"
import {
  createApiToken,
  listApiTokens,
  resolveApiToken,
  revokeApiToken,
} from "../api-tokens"
import {
  decidePermission,
  defaultExecutor,
  getPermissionView,
  runCall,
} from "../permissions"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import { catalogueHandle, entryCall } from "../test-handles"
import { setToolAccess } from "../tool-access"
import type { ToolLevel } from "../constants"
import { prepareServiceSettings, serviceForAssistant } from "./changes"
import { forwardToPublished, publicPort } from "./publication"
import {
  fakeRepositoryTarball,
  startFakeDocker,
  type FakeDocker,
  type FakeProvenance,
} from "./fake-docker"
import {
  parseServiceDefinition,
  type ServiceDefinitionInput,
} from "./definition"
import {
  KeptFailedLaunch,
  keepLaunchCarry,
  loadService,
  saveServiceSettings,
  serviceDial,
  serviceOfDefinition,
  serviceView,
  statusWords,
  writeServiceDefinition,
  type ServiceLaunchInput,
} from "./services"
import { secretNameWhere } from "../secret-meta"
import { toolsWhere } from "../test-servers"

// A call that starts a stopped service waits 45 seconds for it to be healthy;
// the test of one that never is waits this long instead.
vi.mock("./limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./limits")>()),
  START_ON_DEMAND_WAIT_MS: 2_000,
}))

// Services end to end in the core: launched by the owner on an SSH server
// (the test server on 127.0.0.1) whose login runs commands in a real sh,
// with a fake `docker` on its PATH that records what it was given; what the
// service serves is an HTTP server of the test's own, at the port the
// container is published on, which PCP reaches through the SSH connection:
// the test server's forwarding opens it while the container runs.

const PUBLIC = { publicUrl: "http://localhost:3000" }
const FAST = { ...PUBLIC, timing: { waitMs: 1500, intervalMs: 50 } }
const API_KEY = "sk-service-secret-value-1234"
const DIGEST = `sha256:${"a".repeat(64)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let ssh: FakeSsh
let docker: FakeDocker
let authorized: string | null
let http: Server
let httpPort: number
/** What the test's HTTP server answers, by path. */
let answers: Record<string, { status: number; body: string }>
/** Whether the SSH server lets PCP open channels (TCP forwarding on). */
let forwarding: boolean
/** Every port on the SSH server's loopback reaches the test's HTTP server. */
let anyPort = false
/** The tools the MCP server at /mcp lists. */
let mcpTools: Array<{ name: string; description: string }>
/** The Authorization the MCP server at /mcp asks for; null asks for none. */
let mcpAuthorization: string | null
/** The Authorization each request to /mcp came with. */
let mcpSeen: Array<string | null>

const SPEC = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Docs", version: "1" },
  paths: {
    "/things": {
      get: {
        operationId: "list_things",
        summary: "Lists things",
        responses: { "200": { description: "ok" } },
      },
    },
  },
})

/**
 * Just enough of an MCP server, over Streamable HTTP with JSON answers:
 * initialize, its notification and tools/list.
 */
function answerMcp(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "POST") {
    response.writeHead(405).end()
    return
  }

  const authorization = request.headers.authorization ?? null
  mcpSeen.push(authorization)

  if (mcpAuthorization !== null && authorization !== mcpAuthorization) {
    response.writeHead(401).end()
    return
  }

  let body = ""
  request.on("data", (chunk: Buffer) => (body += chunk.toString()))
  request.on("end", () => {
    const message = JSON.parse(body) as {
      id?: number
      method: string
      params?: { protocolVersion?: string }
    }

    if (message.id === undefined) {
      response.writeHead(202).end()
      return
    }

    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "docs", version: "1" },
          }
        : message.method === "tools/list"
          ? {
              tools: mcpTools.map((tool) => ({
                ...tool,
                inputSchema: { type: "object" },
              })),
            }
          : {}

    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
  })
}

async function startHttp(port = 0) {
  http = createHttpServer((request, response) => {
    if (request.url === "/mcp") {
      answerMcp(request, response)
      return
    }

    const url = request.url ?? ""
    const answer = answers[url.startsWith("/search?") ? "/search" : url] ?? {
      status: 404,
      body: "no",
    }
    response.writeHead(answer.status, { "content-type": "application/json" })
    response.end(answer.body)
  })
  await new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve))
  httpPort = (http.address() as AddressInfo).port
}

async function setup(engine: "docker" | "podman" = "docker") {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  authorized = null
  forwarding = true
  mcpTools = [{ name: "convert", description: "Converts a document" }]
  mcpAuthorization = null
  mcpSeen = []
  docker = startFakeDocker({ engine })
  ssh = await startFakeSsh({
    authorizedKey: () => authorized,
    run: docker.run,
    allowForwarding: true,
    // The SSH server's own 127.0.0.1 at the published port: the test's
    // HTTP server, while a container runs (a stopped one refuses).
    connectTo: (host, port) =>
      forwarding &&
      host === "127.0.0.1" &&
      (port === httpPort || anyPort) &&
      Object.values(docker.state().containers).some(
        (container) => container.state === "running",
      )
        ? { host, port: httpPort }
        : null,
  })
  anyPort = false
  answers = {
    "/health": { status: 200, body: "{}" },
    "/openapi.json": { status: 200, body: SPEC },
    "/things": { status: 200, body: "[]" },
  }
  await startHttp()
}

async function teardown() {
  closeAllSshConnections()
  http.closeAllConnections()
  await new Promise<void>((resolve) => http.close(() => resolve()))
  await ssh.close()
  docker.close()
  await cleanup()
}

/** The owner's SSH server, its key in authorized_keys and its host key pinned. */
async function pinnedHost(): Promise<string> {
  const { id } = await createSshServer(ctx, {
    name: "Build box",
    host: "127.0.0.1",
    port: ssh.port,
    username: "deploy",
  })
  authorized = (await getServer(ctx, id)).sshPublicKey
  await syncServerTools(ctx, await getServer(ctx, id), {
    ...PUBLIC,
    byOwner: true,
  })
  return id
}

function definition(
  change: Partial<ServiceDefinitionInput> = {},
): ServiceDefinitionInput {
  return {
    image: `ghcr.io/example/docs@${DIGEST}`,
    source: "ghcr.io/example/docs:latest",
    ports: [{ container: 5001 }],
    env: [
      { name: "API_KEY", required: true },
      { name: "LOG_LEVEL", value: "info" },
    ],
    volumes: [{ name: "data", path: "/data" }],
    health: { kind: "http", port: 5001, path: "/health" },
    registers: {
      kind: "openapi",
      port: 5001,
      specPath: "/openapi.json",
      auth: { env: "API_KEY", header: "X-Api-Key", template: "{{secret}}" },
    },
    ...change,
  }
}

/** What a service that serves an MCP server registers, with no header. */
const MCP = { kind: "mcp", port: 5001, path: "/mcp" } as const
/** The same, sending API_KEY's secret as a bearer token. */
const MCP_WITH_AUTH = {
  ...MCP,
  auth: {
    env: "API_KEY",
    header: "Authorization",
    template: "Bearer {{secret}}",
  },
} as const

async function launchInput(
  hostId: string,
  change: Partial<ServiceLaunchInput> = {},
): Promise<ServiceLaunchInput> {
  const secret = await db().secret.findFirst({
    where: secretNameWhere(ctx, "docs-key"),
  })
  const secretId =
    secret?.id ??
    (await createSecret(ctx, { name: "docs-key", value: API_KEY })).id

  return {
    name: "Docs",
    description: "Turns documents into text.",
    hostId,
    definition: definition(),
    publish: {
      address: "127.0.0.1",
      ports: [{ container: 5001, host: httpPort }],
    },
    env: { API_KEY: secretId },
    ...change,
  }
}

/** Everything the SSH server was asked to run, and the engine's words. */
function everythingSent(): string {
  return JSON.stringify([docker.commands, docker.state().calls])
}

describe(
  "a variable bound to a value PCP made (#162)",
  { timeout: 30_000 },
  () => {
    beforeEach(() => setup())

    it("launches with it only where PCP bound it, and keeps it on the owner's save", async () => {
      const hostId = await pinnedHost()
      const made = await createGeneratedSecret(ctx, {
        name: generatedSecretName("Docs", "API_KEY"),
      })
      const input = await launchInput(hostId, { env: { API_KEY: made.id } })

      // A variable the owner chose takes a text secret of theirs only.
      await expect(launchService(ctx, input, FAST)).rejects.toThrow(
        /not a text secret/,
      )

      const launched = await launchService(
        ctx,
        { ...input, generatedEnv: ["API_KEY"] },
        FAST,
      )
      expect(docker.state().calls.join("\n")).not.toContain(
        await readSecretValue(ctx, made.id),
      )

      // The owner's save keeps PCP's binding as it is…
      await saveServiceSettings(ctx, launched.id, {
        name: (await getServer(ctx, launched.id)).name,
        env: { API_KEY: made.id },
      })
      // …but never takes another value PCP made for something else.
      const other = await createGeneratedSecret(ctx, {
        name: generatedSecretName("Other", "KEY"),
      })
      await expect(
        saveServiceSettings(ctx, launched.id, {
          name: (await getServer(ctx, launched.id)).name,
          env: { API_KEY: other.id },
        }),
      ).rejects.toThrow(/text secrets of yours/)
    })
  },
)

describe("launching a service", { timeout: 30_000 }, () => {
  beforeEach(() => setup())
  afterEach(teardown)

  it("runs the container and registers the endpoint it serves, in one step", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(ctx, await launchInput(hostId), FAST)

    expect(launched.registeredKind).toBe("openapi")
    const service = await getServer(ctx, launched.id)
    expect(service.kind).toBe("service")
    expect(service.tools.map((tool) => tool.name).sort()).toEqual([
      "logs",
      "restart",
      "start",
      "status",
      "stop",
      "update",
    ])

    const endpoint = await getServer(ctx, launched.registeredId!)
    expect(endpoint.kind).toBe("openapi")
    expect(endpoint.url).toBe(`http://127.0.0.1:${httpPort}`)
    expect(endpoint.publicOnly).toBe(false)
    expect(endpoint.authType).toBe("header")
    expect(endpoint.authHeaderName).toBe("X-Api-Key")
    expect(endpoint.tools.map((tool) => tool.name)).toEqual(["list_things"])

    const state = docker.state()
    const container = state.containers["pcp-docs"]!
    expect(container.label).toBe(launched.id)
    expect(container.image).toBe(`ghcr.io/example/docs@${DIGEST}`)
    expect(container.publish).toEqual([`127.0.0.1:${httpPort}:5001`])
    expect(container.volumes).toEqual(["pcp-docs-data:/data"])
    // The values reached the engine through the env file only.
    expect(container.env).toBe(`LOG_LEVEL=info\nAPI_KEY=${API_KEY}\n`)
    expect(everythingSent()).not.toContain(API_KEY)
    // And the file is gone.
    expect(docker.leftovers()).toEqual([])
    expect(state.calls[0]).toEqual([
      "version",
      "--format",
      "{{.Server.Version}}",
    ])
  })

  it("launches another of a service's definition, which both share", async () => {
    const hostId = await pinnedHost()
    const first = await launchService(ctx, await launchInput(hostId), FAST)
    const definitionId = (await getServer(ctx, first.id)).definitionId!
    const shared = await serviceOfDefinition(ctx, definitionId)

    expect(shared.definition.image).toBe(`ghcr.io/example/docs@${DIGEST}`)

    const second = await launchService(
      ctx,
      await launchInput(hostId, {
        name: "Docs two",
        // What another instance brings: its own part only.
        definition: undefined,
        definitionId,
      }),
      FAST,
    )
    const row = await getServer(ctx, second.id)

    expect(row.definitionId).toBe(definitionId)
    expect(docker.state().containers["pcp-docs-two"]!.image).toBe(
      `ghcr.io/example/docs@${DIGEST}`,
    )
    await expect(
      serviceOfDefinition(
        ctx,
        (await getServer(ctx, first.registeredId!)).definitionId!,
      ),
    ).rejects.toThrow(/for an API endpoint/)
  })

  it("finds Podman when that is what the login has", async () => {
    await teardown()
    await setup("podman")
    const hostId = await pinnedHost()
    const launched = await launchService(ctx, await launchInput(hostId), FAST)
    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: launched.id },
    })
    expect(spec.engine).toBe("podman")
    expect(docker.commands.some((line) => line.includes("podman run"))).toBe(
      true,
    )
  })

  it("does not connect to an SSH server whose host key the owner has not pinned", async () => {
    const { id } = await createSshServer(ctx, {
      name: "New box",
      host: "127.0.0.1",
      port: ssh.port,
      username: "deploy",
    })
    await expect(
      launchService(ctx, await launchInput(id), FAST),
    ).rejects.toThrow(/not pinned/)
    expect(docker.commands).toEqual([])
  })

  it("checks everything it can before connecting", async () => {
    const hostId = await pinnedHost()
    const before = docker.commands.length
    const input = await launchInput(hostId)

    await expect(
      launchService(ctx, { ...input, env: {} }, FAST),
    ).rejects.toThrow(/API_KEY/)
    await expect(
      launchService(
        ctx,
        { ...input, definition: definition({ image: "docs:latest" }) },
        FAST,
      ),
    ).rejects.toThrow(/digest/)
    await expect(
      launchService(
        ctx,
        {
          ...input,
          publish: {
            address: "box; id",
            ports: [{ container: 5001, host: 1 }],
          },
        },
        FAST,
      ),
    ).rejects.toThrow(/IP address/)
    await expect(
      launchService(ctx, { ...input, hostId: "nope" }, FAST),
    ).rejects.toThrow(/SSH servers/)
    expect(docker.commands.length).toBe(before)
  })

  it("reaches what it serves through the SSH connection, on the SSH server's loopback", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(ctx, await launchInput(hostId), FAST)
    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: launched.id },
    })

    expect(spec.reach).toBe("tunnel")
    expect(spec.intendedState).toBe("running")
    // Its health check and its schema came through a channel to the
    // published port on the SSH server's own 127.0.0.1.
    expect(ssh.forwards).toContain(`127.0.0.1:${httpPort}`)
    const before = ssh.forwards.length
    const endpoint = await getServer(ctx, launched.registeredId!)
    const listed = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    )
    expect(listed.isError).toBeFalsy()
    expect(ssh.forwards.length).toBeGreaterThan(before)
    // Only ever to the port it publishes, nothing else on that machine.
    expect(new Set(ssh.forwards)).toEqual(new Set([`127.0.0.1:${httpPort}`]))
  })

  it("registers an MCP server it serves and reads its tools through the SSH connection", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({
          env: [],
          registers: { kind: "mcp", port: 5001, path: "/mcp" },
        }),
        env: {},
      }),
      FAST,
    )

    expect(launched.registeredKind).toBe("mcp")
    const server = await getServer(ctx, launched.registeredId!)
    expect(server.url).toBe(`http://127.0.0.1:${httpPort}/mcp`)
    expect(server.tools.map((tool) => tool.name)).toEqual(["convert"])
    expect(ssh.forwards).toContain(`127.0.0.1:${httpPort}`)
  })

  it("registers an MCP server that sends the secret its definition names in a header", async () => {
    const hostId = await pinnedHost()
    mcpAuthorization = `Bearer ${API_KEY}`
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP_WITH_AUTH }),
      }),
      FAST,
    )
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    const server = await getServer(ctx, launched.registeredId!)

    expect(server).toMatchObject({
      kind: "mcp",
      authType: "header",
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
      authSecretId: secret.id,
    })
    expect(server.tools.map((tool) => tool.name)).toEqual(["convert"])
    expect(mcpSeen.length).toBeGreaterThan(0)
    expect(new Set(mcpSeen)).toEqual(new Set([`Bearer ${API_KEY}`]))
  })

  it("makes a value for a generated variable: a secret of the vault, sent by the MCP server and handed to the container", async () => {
    const hostId = await pinnedHost()
    const input = await launchInput(hostId, {
      definition: definition({
        env: [{ name: "API_KEY", required: true, generated: true }],
        registers: MCP_WITH_AUTH,
      }),
      env: {},
    })
    const secretsBefore = await db().secret.count()
    const launched = await launchService(ctx, input, FAST)
    const server = await getServer(ctx, launched.registeredId!)
    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: launched.id },
    })
    const bound = JSON.parse(spec.env) as Record<string, string>

    // One new secret, bound to the variable and to the server's header.
    expect(await db().secret.count()).toBe(secretsBefore + 1)
    expect(bound.API_KEY).toBeTruthy()
    expect(server.authSecretId).toBe(bound.API_KEY)
    const value = await readSecretValue(ctx, bound.API_KEY!)
    expect(value).toMatch(/^[A-Za-z0-9]{48}$/)
    // A value PCP made: managed, named for the service and its variable.
    expect(
      await db().secret.findUniqueOrThrow({
        where: { id: bound.API_KEY },
        select: { kind: true },
      }),
    ).toEqual({ kind: "generated" })

    // Over standard input, never on a command line.
    expect(docker.state().containers["pcp-docs"]!.env).toBe(
      `API_KEY=${value}\n`,
    )
    expect(JSON.stringify(docker.commands)).not.toContain(value)
    expect(new Set(mcpSeen)).toEqual(new Set([`Bearer ${value}`]))

    // The owner saves the MCP server's page as it is: its header keeps
    // sending the value PCP made, which they never chose…
    await updateServer(ctx, launched.registeredId!, {
      name: server.name,
      url: server.url,
      authType: "header",
      authHeaderName: server.authHeaderName,
      authValueTemplate: server.authValueTemplate,
      authSecretId: bound.API_KEY!,
    })
    expect((await getServer(ctx, launched.registeredId!)).authSecretId).toBe(
      bound.API_KEY,
    )
    // …but cannot choose another value PCP made for something else.
    const other = await createGeneratedSecret(ctx, {
      name: generatedSecretName("Other", "KEY"),
    })
    await expect(
      updateServer(ctx, launched.registeredId!, {
        name: server.name,
        url: server.url,
        authType: "header",
        authHeaderName: server.authHeaderName,
        authValueTemplate: server.authValueTemplate,
        authSecretId: other.id,
      }),
    ).rejects.toThrow(/does not exist/)

    // Saved with its variable left to PCP, it keeps the value PCP made.
    expect(
      await saveServiceSettings(ctx, launched.id, { name: "Docs", env: {} }),
    ).toEqual({ envChanged: false })
    expect(
      JSON.parse(
        (
          await db().serviceSpec.findUniqueOrThrow({
            where: { serverId: launched.id },
          })
        ).env,
      ),
    ).toEqual(bound)
  })

  it("makes a value for a generated variable the definition gained since launch, before the container is made again", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(ctx, await launchInput(hostId), FAST)
    await writeServiceDefinition(
      ctx,
      launched.id,
      parseServiceDefinition(
        definition({
          env: [
            { name: "API_KEY", required: true },
            { name: "LOG_LEVEL", value: "info" },
            { name: "SESSION_KEY", generated: true },
          ],
        }),
      ),
    )
    await recreateService(ctx, launched.id, FAST)

    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: launched.id },
    })
    const bound = JSON.parse(spec.env) as Record<string, string>
    expect(bound.SESSION_KEY).toBeTruthy()
    expect(
      await db().secret.findUniqueOrThrow({
        where: { id: bound.SESSION_KEY },
        select: { kind: true },
      }),
    ).toEqual({ kind: "generated" })
    const value = await readSecretValue(ctx, bound.SESSION_KEY!)
    expect(docker.state().containers["pcp-docs"]!.env).toContain(
      `SESSION_KEY=${value}\n`,
    )

    // Made once: the next remake keeps it.
    await recreateService(ctx, launched.id, FAST)
    expect(
      (
        await db().serviceSpec.findUniqueOrThrow({
          where: { serverId: launched.id },
        })
      ).env,
    ).toBe(spec.env)
  })

  it("removes the secrets it made with the service, unless the server it registered is kept and sends one", async () => {
    const hostId = await pinnedHost()
    const generated = {
      definition: definition({
        env: [{ name: "API_KEY", required: true, generated: true }],
        registers: MCP_WITH_AUTH,
      }),
      env: {},
    }
    const first = await launchService(
      ctx,
      await launchInput(hostId, generated),
      FAST,
    )
    const madeFirst = Object.values(
      JSON.parse(
        (
          await db().serviceSpec.findUniqueOrThrow({
            where: { serverId: first.id },
          })
        ).env,
      ) as Record<string, string>,
    )
    expect(madeFirst).toHaveLength(1)
    const ownerSecret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })

    await removeService(
      ctx,
      first.id,
      { volumes: true, registered: true },
      PUBLIC,
    )
    expect(await db().secret.count({ where: { id: madeFirst[0] } })).toBe(0)
    // The owner's own secret stays.
    expect(await db().secret.count({ where: { id: ownerSecret.id } })).toBe(1)

    const second = await launchService(
      ctx,
      await launchInput(hostId, generated),
      FAST,
    )
    const madeSecond = Object.values(
      JSON.parse(
        (
          await db().serviceSpec.findUniqueOrThrow({
            where: { serverId: second.id },
          })
        ).env,
      ) as Record<string, string>,
    )
    await removeService(
      ctx,
      second.id,
      { volumes: true, registered: false },
      PUBLIC,
    )
    // The MCP server it registered is kept, and still sends it.
    expect(await db().secret.count({ where: { id: madeSecond[0] } })).toBe(1)
  })

  it("gives a new service of an old one's name a token of its own: never the one a renamed or removed service still sends", async () => {
    const hostId = await pinnedHost()
    const generated = {
      definition: definition({
        env: [{ name: "API_KEY", required: true, generated: true }],
        registers: MCP_WITH_AUTH,
      }),
      env: {},
    }
    const tokenOf = async (serviceId: string) =>
      (
        JSON.parse(
          (
            await db().serviceSpec.findUniqueOrThrow({
              where: { serverId: serviceId },
            })
          ).env,
        ) as Record<string, string>
      ).API_KEY!

    // Docs, renamed Docs A: its token stays its own.
    const first = await launchService(
      ctx,
      await launchInput(hostId, generated),
      FAST,
    )
    const firstToken = await tokenOf(first.id)
    await saveServiceSettings(ctx, first.id, { name: "Docs A", env: {} })

    // A new Docs gets a token of its own.
    const second = await launchService(
      ctx,
      await launchInput(hostId, generated),
      FAST,
    )
    const secondToken = await tokenOf(second.id)
    expect(secondToken).not.toBe(firstToken)

    // Removed with its MCP server kept: that server still sends its token,
    // and the next Docs does not get it.
    await removeService(
      ctx,
      second.id,
      { volumes: true, registered: false },
      PUBLIC,
    )
    expect(await db().secret.count({ where: { id: secondToken } })).toBe(1)
    const third = await launchService(
      ctx,
      await launchInput(hostId, generated),
      FAST,
    )
    const thirdToken = await tokenOf(third.id)
    expect(thirdToken).not.toBe(secondToken)
    expect(thirdToken).not.toBe(firstToken)
  })

  it("moves the registered server's header to a value its definition gained only once the container is made with it, never on a status or logs read", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP_WITH_AUTH }),
      }),
      FAST,
    )
    const before = (await getServer(ctx, launched.registeredId!)).authSecretId
    const secretsBefore = await db().secret.count()

    // Its definition now has PCP make the header's value.
    await writeServiceDefinition(
      ctx,
      launched.id,
      parseServiceDefinition(
        definition({
          env: [
            { name: "API_KEY", required: true, generated: true },
            { name: "LOG_LEVEL", value: "info" },
          ],
          registers: MCP_WITH_AUTH,
        }),
      ),
    )
    await db().serviceSpec.update({
      where: { serverId: launched.id },
      data: { env: "{}" },
    })

    await readServiceStatus(ctx, launched.id, PUBLIC)
    await readServiceLogs(ctx, launched.id, 10, PUBLIC)
    expect((await getServer(ctx, launched.registeredId!)).authSecretId).toBe(
      before,
    )
    expect(await db().secret.count()).toBe(secretsBefore)

    // Made again: the container and the header take the new value together.
    await recreateService(ctx, launched.id, FAST)
    const bound = (
      JSON.parse(
        (
          await db().serviceSpec.findUniqueOrThrow({
            where: { serverId: launched.id },
          })
        ).env,
      ) as Record<string, string>
    ).API_KEY!
    expect(bound).not.toBe(before)
    expect((await getServer(ctx, launched.registeredId!)).authSecretId).toBe(
      bound,
    )
  })

  it("takes back the value it made when the launch fails", async () => {
    const hostId = await pinnedHost()
    forwarding = false
    const input = await launchInput(hostId, {
      definition: definition({
        env: [{ name: "API_KEY", required: true, generated: true }],
        registers: MCP_WITH_AUTH,
      }),
      env: {},
    })
    const secretsBefore = await db().secret.count()

    await expect(launchService(ctx, input, FAST)).rejects.toThrow(
      /did not become healthy/,
    )
    // The service is kept, failed, and the value stays bound to it.
    expect(await db().secret.count()).toBe(secretsBefore + 1)
  })

  it("refuses to launch an MCP server with a header before its variable has a secret", async () => {
    const hostId = await pinnedHost()
    const before = docker.commands.length

    await expect(
      launchService(
        ctx,
        await launchInput(hostId, {
          definition: definition({
            env: [{ name: "API_KEY" }],
            registers: MCP_WITH_AUTH,
          }),
          env: {},
        }),
        FAST,
      ),
    ).rejects.toThrow(
      /Choose the secret for API_KEY: the MCP server sends it in Authorization/,
    )
    expect(docker.commands.length).toBe(before)
  })

  it("takes everything back when the SSH server does not let PCP through", async () => {
    const hostId = await pinnedHost()
    forwarding = false

    const failure = await launchService(
      ctx,
      await launchInput(hostId),
      FAST,
    ).catch((error: Error) => error)

    expect((failure as Error).message).toMatch(/did not become healthy/)
    expect((failure as Error).message).toMatch(/health check did not answer/)
    expect((failure as Error).message).toMatch(/kept the service/)
    expect(docker.state().containers).toEqual({})
    expect(await db().serviceSpec.count()).toBe(1)
  })

  it("publishes on the SSH server's network only when the owner chooses it", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        publish: {
          address: "0.0.0.0",
          ports: [{ container: 5001, host: httpPort }],
        },
      }),
      FAST,
    )

    expect(docker.state().containers["pcp-docs"]!.publish).toEqual([
      `0.0.0.0:${httpPort}:5001`,
    ])
    // PCP still goes through the SSH connection, to the loopback.
    const endpoint = await getServer(ctx, launched.registeredId!)
    expect(endpoint.url).toBe(`http://127.0.0.1:${httpPort}`)
    expect((await serviceView(ctx, launched.id)).reach).toBe("tunnel")
  })

  it("takes everything back when the container does not stay up", async () => {
    const hostId = await pinnedHost()
    docker.update((state) => {
      state.runState = "exited"
      state.logs = `boot failed with API_KEY=${API_KEY}\n`
    })

    const failure = await launchService(
      ctx,
      await launchInput(hostId),
      FAST,
    ).catch((error: Error) => error)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/exited with code 1/)
    expect((failure as Error).message).toMatch(/removed the container pcp-docs/)
    // Its logs are quoted, without the secret.
    expect((failure as Error).message).toContain("API_KEY=[redacted]")
    expect((failure as Error).message).not.toContain(API_KEY)
    expect(docker.state().containers).toEqual({})
    expect(docker.state().volumesRemoved).toEqual(["pcp-docs-data"])
    // Only the service is kept (failed): nothing it served was made.
    expect(
      await db().mcpServer.count({ where: { kind: { not: "ssh" } } }),
    ).toBe(1)
    expect(await db().serviceSpec.count()).toBe(1)
  })

  it("takes the container and the volumes it made back when the engine cannot start it", async () => {
    const hostId = await pinnedHost()
    docker.update((state) => {
      state.runFailsAfterCreate =
        "Error response from daemon: driver failed programming external connectivity: Bind for 127.0.0.1:5001 failed: port is already allocated"
    })

    const failure = await launchService(
      ctx,
      await launchInput(hostId),
      FAST,
    ).catch((error: Error) => error)

    expect(failure).toBeInstanceOf(Error)
    const message = (failure as Error).message
    expect(message).toMatch(/port is already allocated/)
    expect(message).toMatch(
      /PCP removed the container pcp-docs and the volume pcp-docs-data it made from Build box\./,
    )
    expect(docker.state().containers).toEqual({})
    expect(docker.state().volumes).toEqual([])
    expect(docker.state().volumesRemoved).toEqual(["pcp-docs-data"])
    expect(await db().serviceSpec.count()).toBe(1)
  })

  it("keeps a volume that was there before, and says so", async () => {
    const hostId = await pinnedHost()
    docker.update((state) => {
      state.volumes = ["pcp-docs-data"]
      state.runFailsAfterCreate = "Error: port is already allocated"
    })

    const failure = await launchService(
      ctx,
      await launchInput(hostId),
      FAST,
    ).catch((error: Error) => error)

    expect((failure as Error).message).toMatch(
      /removed the container pcp-docs from Build box and kept the volume pcp-docs-data, which was there before/,
    )
    expect(docker.state().volumes).toEqual(["pcp-docs-data"])
    expect(docker.state().volumesRemoved).toEqual([])
  })

  it("says what is left on the SSH server when the engine will not remove it", async () => {
    const hostId = await pinnedHost()
    docker.update((state) => {
      state.runState = "exited"
      state.failRm = "Error response from daemon: device or resource busy"
    })

    const failure = await launchService(
      ctx,
      await launchInput(hostId),
      FAST,
    ).catch((error: Error) => error)

    expect((failure as Error).message).toMatch(/exited with code 1/)
    expect((failure as Error).message).toMatch(
      /could not take everything back on Build box \(Build box did not remove the container pcp-docs: Error response from daemon: device or resource busy\): remove the container pcp-docs and the volume pcp-docs-data there by hand/,
    )
    expect(await db().serviceSpec.count()).toBe(1)
  })

  it("quotes the first and the last of a long log", async () => {
    const hostId = await pinnedHost()
    docker.update((state) => {
      state.runState = "exited"
      state.logs = Array.from({ length: 50 }, (_, at) => `line ${at + 1}`)
        .join("\n")
        .concat("\n")
    })

    const message = await launchService(ctx, await launchInput(hostId), FAST)
      .then(() => "")
      .catch((error: Error) => error.message)

    expect(message).toMatch(/Its first lines:\nline 1\n/)
    expect(message).toMatch(/line 10\n…\nIts last lines:\nline 41\n/)
    expect(message).not.toContain("line 25\n")
  })

  it("takes everything back when what it serves cannot be registered", async () => {
    const hostId = await pinnedHost()
    answers["/openapi.json"] = { status: 404, body: "missing" }

    await expect(
      launchService(ctx, await launchInput(hostId), FAST),
    ).rejects.toThrow(/kept the service/)
    expect(docker.state().containers).toEqual({})
    // What it served is gone; the service stays, failed.
    expect(
      await db().mcpServer.count({ where: { kind: { not: "ssh" } } }),
    ).toBe(1)
    expect(await db().serviceSpec.count()).toBe(1)
  })

  it("waits for the health check, and gives up when it never passes", async () => {
    const hostId = await pinnedHost()
    answers["/health"] = { status: 503, body: "starting" }

    await expect(
      launchService(ctx, await launchInput(hostId), FAST),
    ).rejects.toThrow(/HTTP 503/)
    expect(docker.state().containers).toEqual({})
  })
})

describe("a running service", { timeout: 30_000 }, () => {
  beforeEach(() => setup())
  afterEach(teardown)

  async function launched() {
    const hostId = await pinnedHost()
    const result = await launchService(ctx, await launchInput(hostId), FAST)
    return {
      ...result,
      service: await getServer(ctx, result.id),
      endpoint: await getServer(ctx, result.registeredId!),
    }
  }

  function textOf(result: { content: unknown }): string {
    return (result.content as Array<{ text: string }>)[0]!.text
  }

  it("says how it is through its status tool", async () => {
    const { service, endpoint } = await launched()
    const result = await callServerTool(ctx, service, "status", {}, PUBLIC)
    const answer = JSON.parse(textOf(result)) as Record<string, unknown>

    expect(result.isError).toBeFalsy()
    expect(answer).toMatchObject({
      state: "running",
      health: "healthy",
      image: `ghcr.io/example/docs@${DIGEST}`,
      engine: "docker 27.3.1",
      host: "Build box",
      serves: endpoint.slug,
      serves_kind: "API endpoint",
    })
  })

  it("reads its logs with the secrets taken out, within bounds", async () => {
    const { service } = await launched()
    docker.update((state) => {
      state.logs = `2026-10-29T10:00:00Z key is ${API_KEY}\n`
    })

    const result = await callServerTool(
      ctx,
      service,
      "logs",
      { lines: 10, since_minutes: 60 },
      PUBLIC,
    )
    expect(textOf(result)).toContain("key is [redacted]")
    expect(textOf(result)).not.toContain(API_KEY)
    expect(docker.state().calls.at(-1)).toEqual([
      "logs",
      "--timestamps",
      "--tail",
      "10",
      "--since",
      "60m",
      "pcp-docs",
    ])
  })

  it.each([
    ["logs", { lines: 0 }],
    ["logs", { lines: 501 }],
    ["logs", { lines: 1.5 }],
    ["logs", { since_minutes: 0 }],
    ["logs", { since_minutes: 7 * 24 * 60 + 1 }],
    ["logs", { tail: 5 }],
    ["status", { verbose: true }],
    ["stop", { force: true }],
    ["exec", {}],
  ])("refuses %s with %j before anything connects", async (tool, args) => {
    const { service } = await launched()
    const before = docker.commands.length
    const refused = await callServerTool(ctx, service, tool, args, PUBLIC)
    expect(refused.isError).toBe(true)
    expect(refused._meta).toEqual({
      "gg.pcp/error": {
        code: tool === "exec" ? "not_found" : "invalid_arguments",
      },
    })
    expect(docker.commands.length).toBe(before)
  })

  it("stops and starts, and a stopped service's tools say so", async () => {
    const { service, endpoint } = await launched()

    const stopped = await callServerTool(ctx, service, "stop", {}, PUBLIC)
    expect(JSON.parse(textOf(stopped))).toMatchObject({ state: "exited" })
    expect(
      (
        await db().serviceSpec.findUniqueOrThrow({
          where: { serverId: service.id },
        })
      ).intendedState,
    ).toBe("stopped")
    expect(docker.state().calls).toContainEqual([
      "stop",
      "--time",
      "30",
      "pcp-docs",
    ])

    // What it serves is gone with it.
    await new Promise<void>((resolve) => http.close(() => resolve()))
    const failure = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    ).catch((error: Error) => error)
    expect((failure as Error).message).toMatch(/Docs service is stopped/)
    // Stopped through PCP, it stays stopped: the call starts nothing.
    expect((failure as Error).message).toMatch(/stopped through PCP/)
    expect(docker.state().calls.filter((call) => call[0] === "start")).toEqual(
      [],
    )
    expect((failure as Error).message).toContain(`${service.slug}/start`)
    expect((failure as Error).message).toContain(
      `page in PCP](http://localhost:3000/servers/${service.id})`,
    )
    expect(await serviceStateLine(ctx, endpoint, PUBLIC.publicUrl)).toMatch(
      /stopped/,
    )

    // Started again (by the owner here), it serves again.
    await startHttp(httpPort)
    const status = await runServiceAction(ctx, service.id, "start", FAST)
    expect(status).toMatchObject({ state: "running", health: "healthy" })
    expect(
      (
        await db().serviceSpec.findUniqueOrThrow({
          where: { serverId: service.id },
        })
      ).intendedState,
    ).toBe("running")
    expect(docker.state().containers["pcp-docs"]!.state).toBe("running")
    const listed = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    )
    expect(listed.isError).toBeFalsy()
  })

  it("embeds search's text through the SSH connection, starting the service once if it stopped", async () => {
    const { endpoint } = await launched()
    answers["/v1/embeddings"] = {
      status: 200,
      body: JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5] }] }),
    }
    const provider = await embeddingProvider(
      ctx,
      {
        provider: "endpoint",
        serverId: endpoint.id,
        model: "",
        embed: { tools: true, skills: true, memories: true },
      },
      PUBLIC.publicUrl,
    )
    const before = ssh.forwards.length

    const vectors = await provider.embed(
      ["PCP search"],
      "query",
      AbortSignal.timeout(10_000),
    )

    expect(vectors.map((vector) => [...vector])).toEqual([[0.5, 0.5]])
    expect(ssh.forwards.length).toBeGreaterThan(before)

    // The SSH server restarted and the engine did not start it again.
    docker.update((state) => {
      state.containers["pcp-docs"]!.state = "exited"
    })

    const again = await provider.embed(
      ["PCP search"],
      "query",
      AbortSignal.timeout(10_000),
    )

    expect(again).toHaveLength(1)
    expect(docker.state().calls).toContainEqual(["start", "pcp-docs"])
  })

  it("starts a service left running when a call finds its container stopped, and tries once more", async () => {
    const { endpoint } = await launched()
    // The SSH server restarted, and the engine did not start it again.
    docker.update((state) => {
      state.containers["pcp-docs"]!.state = "exited"
    })

    const result = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    )

    expect(result.isError).toBeFalsy()
    // The answer first, as ever; what PCP did after it.
    const parts = result.content as Array<{ text: string }>
    expect(parts[0]!.text).toBe("[]")
    expect(parts.at(-1)!.text).toBe(
      "PCP started the service Docs service (docs-service), which was stopped, for this call.",
    )
    expect(docker.state().calls).toContainEqual(["start", "pcp-docs"])
    expect(docker.state().containers["pcp-docs"]!.state).toBe("running")
  })

  it("says why when a call's start does not work", async () => {
    const { endpoint } = await launched()
    docker.update((state) => {
      state.containers["pcp-docs"]!.state = "exited"
    })
    answers["/health"] = { status: 503, body: "broken" }

    const failure = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      { ...PUBLIC },
    ).catch((error: Error) => error)

    expect((failure as Error).message).toMatch(
      /could not be reached\. Docs service was stopped, and PCP could not start it: .*HTTP 503.*, after 2 seconds/,
    )
  })

  it("brings services left running back up after a request, at most once in a while", async () => {
    const { service } = await launched()
    docker.update((state) => {
      state.containers["pcp-docs"]!.state = "exited"
    })
    const now = Date.now() + 60 * 60_000

    expect(await reconcileServices(ctx, PUBLIC, { now })).toEqual({
      started: [service.id],
    })
    expect(docker.state().containers["pcp-docs"]!.state).toBe("running")
    expect(await reconcileServices(ctx, PUBLIC, { now: now + 1000 })).toEqual({
      started: [],
      skipped: "recent",
    })

    // One stopped through PCP stays stopped.
    await runServiceAction(ctx, service.id, "stop", FAST)
    const before = docker.state().calls.length
    expect(
      await reconcileServices(ctx, PUBLIC, { now: now + 60 * 60_000 }),
    ).toEqual({ started: [] })
    expect(docker.state().containers["pcp-docs"]!.state).toBe("exited")
    expect(docker.state().calls.length).toBe(before)
  })

  describe("what the owner typed for it, sealed", () => {
    /** The row as stored: the plain columns and whether the sealed one is set. */
    const stored = (id: string) =>
      db().$queryRawUnsafe<
        Array<{
          container_name: string
          publish: string
          plain_values: string
          sealed_own: Uint8Array | null
        }>
      >(
        `SELECT "container_name", "publish", "plain_values", "sealed_own" FROM "service_spec" WHERE "server_id" = ?`,
        id,
      )

    /** A row as an older PCP wrote it: the values in their plain columns. */
    async function plainRow(id: string) {
      const own = openServiceOwn(
        ctx,
        await db().serviceSpec.findUniqueOrThrow({ where: { serverId: id } }),
      )
      await db().$executeRawUnsafe(
        `UPDATE "service_spec" SET "container_name" = ?, "publish" = ?, "plain_values" = ?, "sealed_own" = NULL WHERE "server_id" = ?`,
        own.containerName,
        own.publish,
        own.values,
        id,
      )
    }

    it("keeps the container's name, where it is published and the typed values in one sealed value", async () => {
      const { service } = await launched()
      const [row] = await stored(service.id)

      expect(row).toMatchObject({
        container_name: "",
        publish: "{}",
        plain_values: "{}",
      })
      expect(row!.sealed_own).not.toBeNull()
      expect(
        openServiceOwn(
          ctx,
          await db().serviceSpec.findUniqueOrThrow({
            where: { serverId: service.id },
          }),
        ),
      ).toMatchObject({ containerName: "pcp-docs" })
      expect((await serviceView(ctx, service.id)).containerName).toBe(
        "pcp-docs",
      )
    })

    it("reads a service from before, brings it up again, and seals it on a request", async () => {
      const { service } = await launched()
      await plainRow(service.id)
      expect((await stored(service.id))[0]).toMatchObject({
        container_name: "pcp-docs",
      })

      // Everything that reads the values works on the old form.
      expect((await serviceView(ctx, service.id)).containerName).toBe(
        "pcp-docs",
      )
      docker.update((state) => {
        state.containers["pcp-docs"]!.state = "exited"
      })
      expect(
        await reconcileServices(ctx, PUBLIC, { now: Date.now() + 3_600_000 }),
      ).toEqual({ started: [service.id] })
      expect(docker.state().containers["pcp-docs"]!.state).toBe("running")

      // Another launched on the same host does not take its name.
      const hostId = (await db().serviceSpec.findFirstOrThrow()).hostId!
      const second = await launchService(
        ctx,
        await launchInput(hostId, { name: "Docs" }),
        FAST,
      )
      expect((await serviceView(ctx, second.id)).containerName).not.toBe(
        "pcp-docs",
      )

      forgetSealedVaults()
      expect(await ensureSealed(ctx)).toBe(true)
      const [row] = await stored(service.id)
      expect(row).toMatchObject({
        container_name: "",
        publish: "{}",
        plain_values: "{}",
      })
      expect(row!.sealed_own).not.toBeNull()
      expect((await serviceView(ctx, service.id)).containerName).toBe(
        "pcp-docs",
      )
    })

    it("travels in an export as it is, and a file from before restores", async () => {
      const { service } = await launched()
      const file = await exportVault(ctx, "export password 123")
      const { payload } = await readExport(file, "export password 123")

      expect(JSON.stringify(payload)).not.toContain("pcp-docs")
      await restoreExport(
        payload,
        { into: "vault", ctx },
        { restoreHostSettings: false },
      )
      expect((await serviceView(ctx, service.id)).containerName).toBe(
        "pcp-docs",
      )
    })
  })

  it("reaches a service launched before tunnels directly, until it is made again", async () => {
    const { service, endpoint } = await launched()
    await db().serviceSpec.update({
      where: { serverId: service.id },
      data: { reach: "direct" },
    })
    const before = ssh.forwards.length

    const direct = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    )
    expect(direct.isError).toBeFalsy()
    expect(ssh.forwards.length).toBe(before)

    await updateService(ctx, service.id, FAST)
    expect(
      (
        await db().serviceSpec.findUniqueOrThrow({
          where: { serverId: service.id },
        })
      ).reach,
    ).toBe("tunnel")
    const tunnelled = await callServerTool(
      ctx,
      endpoint,
      "list_things",
      {},
      PUBLIC,
    )
    expect(tunnelled.isError).toBeFalsy()
    expect(ssh.forwards.length).toBeGreaterThan(before)
  })

  it("never reaches a tunnelled service's endpoint from PCP's machine", async () => {
    const { endpoint } = await launched()
    // Its SSH server's host key forgotten: no channel, and no way around.
    for (const { id } of await db().mcpServer.findMany({
      where: { kind: "ssh" },
    })) {
      await writeServer(ctx, id, { sshHostKey: null })
    }
    closeAllSshConnections()

    await expect(
      callServerTool(ctx, endpoint, "list_things", {}, PUBLIC),
    ).rejects.toThrow(/not pinned/)
    await expect(downloadSpec(endpoint)).rejects.toThrow(
      /re-read its schema on its page/,
    )
    const sync = await syncServerTools(ctx, endpoint, PUBLIC)
    expect(sync.status).toBe("error")
    expect(sync.message).toMatch(/not pinned/)
  })

  it("makes the container again when a secret it takes changes", async () => {
    const { service } = await launched()
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    await updateSecret(ctx, secret.id, { value: "sk-rotated-value-5678" })

    const outcomes = await restartServicesUsingSecret(ctx, secret.id, FAST)
    expect(outcomes).toEqual([
      {
        id: service.id,
        ok: true,
        message: "Docs service is running and healthy.",
      },
    ])
    const state = docker.state()
    expect(state.envFiles.at(-1)).toBe(
      "LOG_LEVEL=info\nAPI_KEY=sk-rotated-value-5678\n",
    )
    expect(state.containers["pcp-docs"]!.env).toContain("sk-rotated-value-5678")
    expect(everythingSent()).not.toContain("sk-rotated-value-5678")
  })

  it("gives the MCP server it registered the header a definition gained, and the secret bound now, when it is made again", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP }),
      }),
      FAST,
    )
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    expect((await getServer(ctx, launched.registeredId!)).authType).toBe("none")

    // The definition gains a header (a linked repository's, say): the
    // server sends nothing new until the container is made again.
    mcpAuthorization = `Bearer ${API_KEY}`
    await writeServiceDefinition(
      ctx,
      launched.id,
      parseServiceDefinition(definition({ registers: MCP_WITH_AUTH })),
    )
    expect((await getServer(ctx, launched.registeredId!)).authType).toBe("none")

    await updateService(ctx, launched.id, FAST)
    const after = await getServer(ctx, launched.registeredId!)
    expect(after).toMatchObject({
      authType: "header",
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
      authSecretId: secret.id,
      // Its tools are read again with the new credential, in the same request.
      status: "ok",
    })
    expect(after.lastSyncedAt).not.toBeNull()
    expect(mcpSeen.at(-1)).toBe(`Bearer ${API_KEY}`)

    // Another secret bound to the variable: the remake the save asks for
    // has the server send that one.
    const other = await createSecret(ctx, {
      name: "docs-key-two",
      value: "sk-other-service-value-9876",
    })
    await saveServiceSettings(ctx, launched.id, {
      name: (await getServer(ctx, launched.id)).name,
      env: { API_KEY: other.id },
    })
    await recreateService(ctx, launched.id, FAST)
    expect((await getServer(ctx, launched.registeredId!)).authSecretId).toBe(
      other.id,
    )
  })

  it("leaves the MCP server's credential alone when the definition names no header, or the owner moved it to OAuth", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP }),
      }),
      FAST,
    )
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    // The owner's own header, on the server's page.
    await writeServer(ctx, launched.registeredId!, {
      authType: "header",
      authHeaderName: "X-Owner",
      authValueTemplate: "{{secret}}",
      authSecretId: secret.id,
    })

    await recreateService(ctx, launched.id, FAST)
    expect(await getServer(ctx, launched.registeredId!)).toMatchObject({
      authType: "header",
      authHeaderName: "X-Owner",
    })

    await writeServer(ctx, launched.registeredId!, {
      authType: "oauth",
      authHeaderName: null,
      authValueTemplate: null,
      authSecretId: null,
    })
    await writeServiceDefinition(
      ctx,
      launched.id,
      parseServiceDefinition(definition({ registers: MCP_WITH_AUTH })),
    )
    await recreateService(ctx, launched.id, FAST)
    expect(await getServer(ctx, launched.registeredId!)).toMatchObject({
      authType: "oauth",
      authSecretId: null,
    })
  })

  it("keeps a remake that worked when the MCP server it registered cannot take the header, and says so there and in the answer", async () => {
    const hostId = await pinnedHost()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP }),
      }),
      FAST,
    )
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    // The owner's own header, with a further one named as the definition's
    // header will be.
    await writeServer(ctx, launched.registeredId!, {
      authType: "header",
      authHeaderName: "X-Owner",
      authValueTemplate: "{{secret}}",
      authSecretId: secret.id,
    })
    await db().serverAuthHeader.create({
      data: {
        id: "extra-authorization",
        serverId: launched.registeredId!,
        position: 0,
        plainHeaderName: "authorization",
        plainValueTemplate: "Bearer {{secret}}",
        secretId: secret.id,
      },
    })
    await writeServiceDefinition(
      ctx,
      launched.id,
      parseServiceDefinition(definition({ registers: MCP_WITH_AUTH })),
    )

    const { status } = await updateService(ctx, launched.id, FAST)

    // The container was made again and runs: the remake worked.
    expect(status.state).toBe("running")
    expect(docker.state().containers["pcp-docs"]!.state).toBe("running")
    expect(status.note).toMatch(
      /could not take API_KEY's secret in Authorization and sends what it did before: .* sends Authorization as a further header already: take that one out on its page and update the service again, or set the header there yourself\./,
    )
    expect(statusWords("Docs", status)).toContain(status.note)

    // The server it registered says what failed, and keeps its header.
    expect(await getServer(ctx, launched.registeredId!)).toMatchObject({
      authType: "header",
      authHeaderName: "X-Owner",
      status: "error",
      statusMessage: status.note,
    })

    // Made again later, it says the same.
    const again = await recreateService(ctx, launched.id, FAST)
    expect(again.note).toBe(status.note)
  })

  describe("the tools of the MCP server it registered, after a remake", () => {
    async function launchedMcp() {
      const hostId = await pinnedHost()
      const launched = await launchService(
        ctx,
        await launchInput(hostId, {
          definition: definition({ registers: MCP }),
        }),
        FAST,
      )

      return launched
    }

    async function toolNames(serverId: string): Promise<string[]> {
      return (await toolsWhere(ctx, { serverId })).map((tool) => tool.name)
    }

    it("are read again at once when an update changes them", async () => {
      const launched = await launchedMcp()
      expect(await toolNames(launched.registeredId!)).toEqual(["convert"])

      mcpTools = [
        { name: "convert", description: "Converts a document" },
        { name: "merge", description: "Merges documents" },
      ]
      await updateService(ctx, launched.id, FAST)

      expect(await toolNames(launched.registeredId!)).toEqual([
        "convert",
        "merge",
      ])
      expect(await getServer(ctx, launched.registeredId!)).toMatchObject({
        status: "ok",
      })
    })

    it("are read again when a secret it takes changes", async () => {
      const launched = await launchedMcp()
      const secret = await db().secret.findFirstOrThrow({
        where: secretNameWhere(ctx, "docs-key"),
      })
      mcpTools = [{ name: "split", description: "Splits a document" }]
      await updateSecret(ctx, secret.id, { value: "sk-rotated-value-5678" })

      await restartServicesUsingSecret(ctx, secret.id, FAST)

      expect(await toolNames(launched.registeredId!)).toEqual(["split"])
    })

    it("are read again when the owner's Start makes a missing container again", async () => {
      const launched = await launchedMcp()
      const service = await getServer(ctx, launched.id)
      mcpTools = [{ name: "split", description: "Splits a document" }]
      docker.update((state) => {
        delete state.containers["pcp-docs"]
      })

      await runServiceAction(ctx, service.id, "start", FAST)

      expect(await toolNames(launched.registeredId!)).toEqual(["split"])
    })

    it("are read again when an assistant's start makes a missing container again", async () => {
      const launched = await launchedMcp()
      const service = await getServer(ctx, launched.id)
      mcpTools = [{ name: "split", description: "Splits a document" }]
      docker.update((state) => {
        delete state.containers["pcp-docs"]
      })

      const answer = await callServerTool(ctx, service, "start", {}, FAST)

      expect(answer.isError).toBeFalsy()
      expect(docker.state().containers["pcp-docs"]!.state).toBe("running")
      expect(await toolNames(launched.registeredId!)).toEqual(["split"])
    })

    it("take a changed schema at an assistant's address only from the owner's remake", async () => {
      const { service, endpoint } = await launched()
      const changed = JSON.stringify({
        ...JSON.parse(SPEC),
        paths: {
          ...JSON.parse(SPEC).paths,
          "/more": {
            get: {
              operationId: "list_more",
              responses: { "200": { description: "ok" } },
            },
          },
        },
      })
      await db().mcpServer.update({
        where: { id: endpoint.id },
        data: { specUrlFromAssistant: true },
      })
      answers["/openapi.json"] = { status: 200, body: changed }
      const gone = () =>
        docker.update((state) => {
          delete state.containers["pcp-docs"]
        })
      const names = () => toolNames(endpoint.id)

      expect(await names()).toEqual(["list_things"])

      // An assistant's start: the tools are read, but from the copy the
      // owner approved.
      gone()
      await callServerTool(ctx, service, "start", {}, FAST)
      expect(await names()).toEqual(["list_things"])
      expect((await getServer(ctx, endpoint.id)).statusMessage).toMatch(
        /has changed since it was approved/,
      )

      // The owner's remake takes the new document.
      gone()
      await runServiceAction(ctx, service.id, "start", FAST)
      expect(await names()).toEqual(["list_more", "list_things"])
    })

    it("a read that fails is a note, and the remake still worked", async () => {
      const launched = await launchedMcp()
      // The server now wants a header the registered server does not send.
      mcpAuthorization = "Bearer something-else"

      const { status } = await updateService(ctx, launched.id, FAST)

      expect(status.state).toBe("running")
      expect(status.note).toMatch(/could not read its tools/)
      expect(statusWords("Docs", status)).toContain(status.note)
      expect(await toolNames(launched.registeredId!)).toEqual(["convert"])
    })
  })

  it("names the service among what uses its secret, which cannot be deleted under it", async () => {
    const { service } = await launched()
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "docs-key"),
    })
    const uses = (await secretUses(ctx)).get(secret.id)?.uses ?? []
    expect(uses.map((use) => use.kind).sort()).toEqual([
      "API endpoint",
      "service",
    ])
    expect(uses.find((use) => use.kind === "service")?.slug).toBe(service.slug)
    await expect(deleteSecret(ctx, secret.id)).rejects.toThrow(/Docs service/)
  })

  it("updates to the newest image of its source, pinned by digest", async () => {
    const { service } = await launched()
    const result = await updateService(ctx, service.id, FAST)
    const newer = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`

    expect(result).toMatchObject({ image: newer, changed: true })
    expect(docker.state().containers["pcp-docs"]!.image).toBe(newer)
    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: service.id },
    })
    expect(JSON.parse(openServiceSpec(ctx, spec).definition).image).toBe(newer)
    expect((await readServiceStatus(ctx, service.id, PUBLIC)).upToDate).toBe(
      true,
    )
  })

  it("leaves the definition as it was when the image to update to cannot be pulled", async () => {
    const { service } = await launched()
    const missing = `ghcr.io/example/docs@sha256:${"c".repeat(64)}`
    const rowBefore = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: service.id },
    })
    const containerBefore = docker.state().containers["pcp-docs"]!.image
    docker.update((state) => {
      state.failPull.push(missing)
    })

    const failure = await updateService(ctx, service.id, FAST, {
      image: missing,
    }).catch((error: Error) => error)

    expect((failure as Error).message).toContain(missing)
    expect((failure as Error).message).toMatch(/nothing was changed/)
    const rowAfter = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: service.id },
    })
    expect(rowAfter.hash).toBe(rowBefore.hash)
    expect(
      JSON.parse(openServiceSpec(ctx, rowAfter).definition).image,
    ).not.toBe(missing)
    expect(docker.state().containers["pcp-docs"]!.image).toBe(containerBefore)
  })

  it("marks the service failed when its container cannot be made again, and says how to retry", async () => {
    const { service } = await launched()
    docker.update((state) => {
      state.runFailsAfterCreate = "Error: port is already allocated"
    })

    const failure = await updateService(ctx, service.id, FAST).catch(
      (error: Error) => error,
    )

    expect((failure as Error).message).toMatch(
      /Docs service could not be made again: .*port is already allocated/,
    )
    expect((failure as Error).message).toMatch(
      /Its old container is gone; its volumes and settings stay\..*Start on its page or its start tool makes it again/s,
    )
    // The container it made is taken out; the data stays.
    expect(docker.state().containers).toEqual({})
    expect(docker.state().volumes).toEqual(["pcp-docs-data"])
    const row = await getServer(ctx, service.id)
    expect(row.status).toBe("error")
    expect(row.statusMessage).toMatch(/Start makes it again/)

    // Once the port is free, Start makes it again.
    docker.update((state) => {
      state.runFailsAfterCreate = null
    })
    const status = await runServiceAction(ctx, service.id, "start", FAST)
    expect(status.state).toBe("running")
    expect((await getServer(ctx, service.id)).status).toBe("ok")
  })

  it("is removed on its own page only, with its container and what it served", async () => {
    const { service, endpoint } = await launched()
    await expect(deleteServer(ctx, service.id)).rejects.toThrow(/own page/)

    const said = await removeService(
      ctx,
      service.id,
      { volumes: true, registered: true },
      PUBLIC,
    )
    expect(said).toMatch(/Removed the container pcp-docs and its volumes/)
    expect(docker.state().containers).toEqual({})
    expect(docker.state().volumesRemoved).toEqual(["pcp-docs-data"])
    expect(
      await db().mcpServer.findUnique({ where: { id: endpoint.id } }),
    ).toBe(null)
    expect(await db().serviceSpec.count()).toBe(0)
    expect(await db().serverDefinition.count()).toBe(0)
  })

  it("tells the owner of a Podman service how it starts again with its machine", async () => {
    await teardown()
    await setup("podman")
    const { service } = await launched()
    const view = await serviceView(ctx, service.id)

    expect(view.engine).toBe("podman")
    expect(view.host?.username).toBe("deploy")
    expect(view.intent).toBe("running")
  })

  it("travels in an export and comes back with a restore", async () => {
    const { service } = await launched()
    const before = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: service.id },
    })
    const file = await exportVault(ctx, "export password 123")
    const { payload, preview } = await readExport(file, "export password 123")
    expect(preview.counts.services).toBe(1)
    expect(JSON.stringify(payload)).not.toContain(API_KEY)

    await db().serviceSpec.deleteMany()
    await restoreExport(
      payload,
      { into: "vault", ctx },
      {
        restoreHostSettings: false,
      },
    )
    expect(
      await db().serviceSpec.findUniqueOrThrow({
        where: { serverId: service.id },
      }),
    ).toEqual(before)
  })
})

describe(
  "host ports PCP picks, and a launch that failed",
  {
    timeout: 40_000,
  },
  () => {
    beforeEach(async () => {
      await setup()
      anyPort = true
    })
    afterEach(teardown)

    const AUTO = { address: "127.0.0.1", ports: [{ container: 5001 }] }

    it("picks a free port when the host port is left out, and uses it everywhere", async () => {
      const hostId = await pinnedHost()
      const busy = 20_000
      docker.update((state) => {
        state.busyPorts = [busy]
      })
      const launched = await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      )
      const port = launched.publish!.ports[0]!

      expect(port.auto).toBe(true)
      expect(port.host).toBeGreaterThanOrEqual(20_000)
      expect(port.host).not.toBe(busy)
      expect(launched.message).toContain(
        `127.0.0.1: ${port.host} → 5001 (a free port PCP picked)`,
      )
      expect(docker.state().containers["pcp-docs"]!.publish).toEqual([
        `127.0.0.1:${port.host}:5001`,
      ])
      const view = await serviceView(ctx, launched.id)
      expect(view.publish.ports).toEqual([
        { container: 5001, host: port.host, auto: true },
      ])
      expect((await getServer(ctx, launched.registeredId!)).url).toBe(
        `http://127.0.0.1:${port.host}`,
      )
    })

    it("refuses a port PCP picks only on the SSH server's own loopback", async () => {
      const hostId = await pinnedHost()

      await expect(
        launchService(
          ctx,
          await launchInput(hostId, {
            publish: { address: "0.0.0.0", ports: [{ container: 5001 }] },
          }),
          FAST,
        ),
      ).rejects.toThrow(/needs a host port .* loopback/)
      expect(await db().serviceSpec.count()).toBe(0)
    })

    it("refuses an explicit port that is taken before it makes anything, and keeps the service to change it", async () => {
      const hostId = await pinnedHost()
      docker.update((state) => {
        state.busyPorts = [8081]
      })

      const failure = await launchService(
        ctx,
        await launchInput(hostId, {
          publish: {
            address: "127.0.0.1",
            ports: [{ container: 5001, host: 8081 }],
          },
        }),
        FAST,
      ).catch((error: unknown) => error)

      expect(failure).toBeInstanceOf(KeptFailedLaunch)
      const message = (failure as KeptFailedLaunch).message
      expect(message).toMatch(
        /Port 8081 on Build box \(.*\) is already in use by something else, so PCP did not start pcp-docs/,
      )
      expect(message).toMatch(/marked failed/)
      // The link to its page is last.
      expect(
        message
          .trim()
          .endsWith(
            `](${PUBLIC.publicUrl}/servers/${(failure as KeptFailedLaunch).serviceId})`,
          ),
      ).toBe(true)
      // Nothing was made on the SSH server.
      expect(docker.state().calls.some((words) => words[0] === "run")).toBe(
        false,
      )
      expect(docker.state().containers).toEqual({})

      const id = (failure as KeptFailedLaunch).serviceId
      const view = await serviceView(ctx, id)
      expect(view.failure).toMatch(/already in use/)
      expect(view.ask.ports).toEqual([{ container: 5001, host: 8081 }])

      // The owner changes the port on its page and launches it again.
      const again = await relaunchService(
        ctx,
        id,
        { ports: [{ container: 5001 }] },
        { ...FAST, launch: true },
      )
      expect(again?.publish?.ports[0]?.auto).toBe(true)
      expect((await serviceView(ctx, id)).failure).toBe(null)
      expect(again?.registeredId).toBeTruthy()
    })

    it("moves the MCP server it registered to the port a remake picks", async () => {
      const hostId = await pinnedHost()
      const launched = await launchService(
        ctx,
        await launchInput(hostId, {
          publish: AUTO,
          definition: definition({
            env: [{ name: "LOG_LEVEL", value: "info" }],
            registers: MCP,
          }),
          env: {},
        }),
        FAST,
      )
      const first = launched.publish!.ports[0]!.host
      docker.update((state) => {
        state.busyPorts = [first]
      })

      await recreateService(ctx, launched.id, FAST)
      const second = (await serviceView(ctx, launched.id)).publish.ports[0]!
        .host

      expect(second).not.toBe(first)
      expect((await getServer(ctx, launched.registeredId!)).url).toBe(
        `http://127.0.0.1:${second}/mcp`,
      )
    })

    it("refuses at once when the engine says the port the owner named is taken, and PCP cannot read what listens", async () => {
      const hostId = await pinnedHost()
      docker.withoutSs()
      docker.update((state) => {
        state.busyPorts = [8081]
      })

      const failure = (await launchService(
        ctx,
        await launchInput(hostId, {
          definition: definition({
            ports: [{ container: 5001 }, { container: 5002 }],
            health: { kind: "http", port: 5001, path: "/health" },
          }),
          publish: {
            address: "127.0.0.1",
            ports: [{ container: 5001 }, { container: 5002, host: 8081 }],
          },
        }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch

      expect(failure).toBeInstanceOf(KeptFailedLaunch)
      expect(failure.message).toMatch(
        /Port 8081 on Build box .* is already in use by something else/,
      )
      // One try: the port PCP did not pick is never moved by picking again.
      expect(
        docker.state().calls.filter((words) => words[0] === "run"),
      ).toHaveLength(1)
    })

    it("keeps its port when it is remade, and picks another when something took it", async () => {
      const hostId = await pinnedHost()
      const launched = await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      )
      const first = launched.publish!.ports[0]!.host

      await recreateService(ctx, launched.id, FAST)
      expect((await serviceView(ctx, launched.id)).publish.ports[0]!.host).toBe(
        first,
      )
      expect(docker.state().containers["pcp-docs"]!.publish).toEqual([
        `127.0.0.1:${first}:5001`,
      ])

      docker.update((state) => {
        state.busyPorts = [first]
      })
      await recreateService(ctx, launched.id, FAST)
      const second = (await serviceView(ctx, launched.id)).publish.ports[0]!
      expect(second.host).not.toBe(first)
      expect(second.auto).toBe(true)
      expect(docker.state().containers["pcp-docs"]!.publish).toEqual([
        `127.0.0.1:${second.host}:5001`,
      ])

      // What it registered follows the new port, and a call goes through.
      const endpoint = await getServer(ctx, launched.registeredId!)
      expect(endpoint.url).toBe(`http://127.0.0.1:${second.host}`)
      expect(endpoint.specUrl).toBe(
        `http://127.0.0.1:${second.host}/openapi.json`,
      )
      const called = await callServerTool(
        ctx,
        endpoint,
        "list_things",
        {},
        PUBLIC,
      )
      expect(called.isError).not.toBe(true)
    })

    it("keeps a failed launch, marked failed, with no container, and says so to an assistant", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch

      expect(failure).toBeInstanceOf(KeptFailedLaunch)
      expect(failure.message).toMatch(/did not become healthy/)
      expect(docker.state().containers).toEqual({})
      const id = failure.serviceId
      const view = await serviceView(ctx, id)
      expect(view.failure).toMatch(/did not become healthy/)
      expect(view.ask.ports).toEqual([{ container: 5001 }])
      expect(view.registered).toBe(null)

      const service = await getServer(ctx, id)
      expect(service.status).toBe("error")

      const textOf = (result: { content: unknown }) =>
        (result.content as Array<{ text: string }>)[0]!.text
      const link = `[Change Docs service and launch it again in PCP](${PUBLIC.publicUrl}/servers/${id})`

      for (const tool of ["status", "start", "restart", "logs"] as const) {
        const answered = await callServerTool(ctx, service, tool, {}, PUBLIC)
        const text = textOf(answered)

        expect(text).toMatch(/failed to launch and PCP kept it, marked failed/)
        expect(text).toMatch(/call check_server with server "docs-service"/)
        // The link to its page is last, never a bare address in JSON.
        expect(text.trim().endsWith(link)).toBe(true)
        expect(answered.structuredContent).toMatchObject({
          kind: "needs_owner",
          url: `${PUBLIC.publicUrl}/servers/${id}`,
        })
        expect(JSON.stringify(answered.structuredContent)).not.toContain(
          "summary",
        )
      }

      expect(docker.state().containers).toEqual({})
      // Nothing starts it by itself.
      await reconcileServices(ctx, PUBLIC, { now: Date.now() + 3_600_000 })
      expect(docker.state().containers).toEqual({})

      // An update touches nothing of it: not its definition either.
      const before = JSON.stringify((await serviceView(ctx, id)).definition)
      await expect(updateService(ctx, id, FAST)).rejects.toThrow(
        /failed to launch/,
      )
      expect(JSON.stringify((await serviceView(ctx, id)).definition)).toBe(
        before,
      )
    })

    it("launches a failed service again once what stopped it is fixed, on the same service", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch
      forwarding = true

      const again = await relaunchService(
        ctx,
        failure.serviceId,
        {},
        {
          ...FAST,
          launch: true,
        },
      )

      expect(again?.id).toBe(failure.serviceId)
      expect(again?.registeredKind).toBe("openapi")
      expect((await serviceView(ctx, failure.serviceId)).failure).toBe(null)
      expect(await db().serviceSpec.count()).toBe(1)
      expect(docker.state().containers["pcp-docs"]).toBeTruthy()
    })

    it("keeps it failed when the launch fails again", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch

      await expect(
        relaunchService(ctx, failure.serviceId, {}, { ...FAST, launch: true }),
      ).rejects.toBeInstanceOf(KeptFailedLaunch)
      expect((await serviceView(ctx, failure.serviceId)).failure).toBeTruthy()
      expect(docker.state().containers).toEqual({})
    })

    it("lets the owner change a failed service's host ports only on the loopback", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, {
          publish: {
            address: "0.0.0.0",
            ports: [{ container: 5001, host: httpPort }],
          },
        }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch

      await expect(
        relaunchService(
          ctx,
          failure.serviceId,
          { ports: [{ container: 5001, host: 9999 }] },
          FAST,
        ),
      ).rejects.toThrow(/needs a new proposal/)
      // Nor one that is not failed.
      forwarding = true
      await relaunchService(
        ctx,
        failure.serviceId,
        {},
        { ...FAST, launch: true },
      )
      await expect(
        relaunchService(ctx, failure.serviceId, { values: {} }, FAST),
      ).rejects.toThrow(/did not fail to launch/)
    })

    it("gives the token an assistant's proposal named what the owner chose for it, once the kept service is launched again", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch
      const { token } = await createApiToken(ctx, {
        name: "Claude",
        allowAllServers: false,
        serverIds: [hostId],
      })
      const tokenId = (await resolveApiToken(token))!.tokenId

      await keepLaunchCarry(ctx, failure.serviceId, {
        tokenId,
        access: [{ pattern: "list_*", access: "allowed" }],
      })
      // Nothing is given before it runs.
      expect(
        await db().apiTokenServer.count({
          where: { tokenId, serverId: failure.serviceId },
        }),
      ).toBe(0)

      // Saving its settings keeps what was chosen.
      forwarding = true
      await relaunchService(ctx, failure.serviceId, { values: {} }, FAST)
      const again = await relaunchService(
        ctx,
        failure.serviceId,
        {},
        { ...FAST, launch: true },
      )

      const reached = await db().apiTokenServer.findMany({
        where: { tokenId },
        select: { serverId: true },
      })
      expect(reached.map((row) => row.serverId)).toEqual(
        expect.arrayContaining([failure.serviceId, again!.registeredId!]),
      )
    })

    it("is removed like any service", async () => {
      const hostId = await pinnedHost()
      forwarding = false
      const failure = (await launchService(
        ctx,
        await launchInput(hostId, { publish: AUTO }),
        FAST,
      ).catch((error: unknown) => error)) as KeptFailedLaunch

      await removeService(
        ctx,
        failure.serviceId,
        { volumes: true, registered: true },
        PUBLIC,
      )
      expect(await db().serviceSpec.count()).toBe(0)
      expect(
        await db().mcpServer.count({ where: { kind: { not: "ssh" } } }),
      ).toBe(0)
    })
  },
)

describe("a service's files folder", { timeout: 30_000 }, () => {
  beforeEach(() => setup())
  afterEach(async () => {
    forgetResourceLimits()
    await teardown()
  })

  const PDF = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n")

  async function launchedWithFiles(
    files: ServiceDefinitionInput["files"] | null = {
      volume: "data",
      path: "/data",
    },
  ) {
    const hostId = await pinnedHost()
    const input = await launchInput(hostId, {
      definition: definition(files ? { files } : {}),
    })
    const result = await launchService(ctx, input, FAST)
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const tokenId = (await resolveApiToken(token))!.tokenId
    return { service: await getServer(ctx, result.id), tokenId }
  }

  async function keep(tokenId: string, bytes = PDF, name = "report.pdf") {
    return (
      await keepBytes(ctx, {
        tokenId,
        serverId: null,
        toolName: "test",
        bytes,
        mediaType: "application/pdf",
        name,
      })
    ).id
  }

  function call(
    service: Awaited<ReturnType<typeof launchedWithFiles>>["service"],
    tokenId: string,
    tool: string,
    args: Record<string, unknown>,
  ) {
    return callServerTool(ctx, service, tool, args, {
      ...PUBLIC,
      tokenId,
      keep: resultKeepers(ctx, tokenId).text,
      keepBytes: resultKeepers(ctx, tokenId).bytes,
      open: resultOpener(ctx, tokenId),
    })
  }

  function textOf(result: { content: unknown }): string {
    return (result.content as Array<{ text: string }>)
      .map((part) => part.text)
      .join("\n")
  }

  function codeOf(result: { _meta?: Record<string, unknown> }): unknown {
    return (result._meta?.["gg.pcp/error"] as { code?: string })?.code
  }

  it("offers put_file and get_file only with a files folder in one of its volumes", async () => {
    const { service } = await launchedWithFiles()
    expect(service.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["put_file", "get_file"]),
    )
    expect(
      service.tools.find((tool) => tool.name === "put_file")!.description,
    ).toContain("/data")

    expect(() =>
      parseServiceDefinition(
        definition({ files: { volume: "cache", path: "/data" } }),
      ),
    ).toThrow(/not one of the service's volumes/)
    expect(() =>
      parseServiceDefinition(
        definition({ files: { volume: "data", path: "/etc" } }),
      ),
    ).toThrow(/not in the volume data/)
    expect(() =>
      parseServiceDefinition(
        definition({ files: { volume: "data", path: "/data/../etc" } }),
      ),
    ).toThrow()
    expect(
      parseServiceDefinition(
        definition({ files: { volume: "data", path: "/data/in" } }),
      ).files,
    ).toEqual({ volume: "data", path: "/data/in" })
  })

  it("puts a kept file into the volume with the engine's cp, and gets it back", async () => {
    const { service, tokenId } = await launchedWithFiles()
    const id = await keep(tokenId)
    const before = docker.commands.length

    const put = await call(service, tokenId, "put_file", {
      file: { $result: id },
      path: "in/report.pdf",
    })
    expect(put.isError, textOf(put)).toBeFalsy()
    expect(put.structuredContent).toMatchObject({
      path: "/data/in/report.pdf",
      size: PDF.length,
    })
    // On the SSH server: the engine's own cp, the bytes on standard input.
    const words = docker.state().calls.slice(-2)
    expect(words).toEqual([
      ["cp", "pcp-docs:/data/in/report.pdf", "-"],
      ["cp", "-", "pcp-docs:/data"],
    ])
    expect(docker.commands.slice(before).join("\n")).not.toContain("PDF-1.7")
    expect(
      readFileSync(`${docker.volumeDir("pcp-docs-data")}/in/report.pdf`),
    ).toEqual(PDF)

    // What the service's tools wrote, read back by its full path.
    writeFileSync(
      `${docker.volumeDir("pcp-docs-data")}/in/report.txt`,
      "the text",
    )
    const got = await call(service, tokenId, "get_file", {
      path: "/data/in/report.txt",
    })
    expect(got.isError, textOf(got)).toBeFalsy()
    const answer = got.structuredContent as {
      result: { $result: string }
      size: number
      name: string
    }
    expect(answer).toMatchObject({ name: "report.txt", size: 8 })
    const opened = await resultOpener(ctx, tokenId)(answer.result.$result)
    expect(opened!.bytes().toString()).toBe("the text")

    // And the PDF it was given, round trip.
    const back = await call(service, tokenId, "get_file", {
      path: "in/report.pdf",
    })
    const backId = (back.structuredContent as { result: { $result: string } })
      .result.$result
    expect((await resultOpener(ctx, tokenId)(backId))!.bytes()).toEqual(PDF)
  })

  it("replaces a file only with overwrite, and never a folder", async () => {
    const { service, tokenId } = await launchedWithFiles()
    const first = await keep(tokenId)
    const second = await keep(tokenId, Buffer.from("second"))
    await call(service, tokenId, "put_file", {
      file: { $result: first },
      path: "report.pdf",
    })

    const refused = await call(service, tokenId, "put_file", {
      file: { $result: second },
      path: "report.pdf",
    })
    expect(refused.isError).toBe(true)
    expect(codeOf(refused)).toBe("conflict")
    expect(textOf(refused)).toMatch(/already a file at \/data\/report\.pdf/)
    const volume = docker.volumeDir("pcp-docs-data")
    expect(readFileSync(`${volume}/report.pdf`)).toEqual(PDF)

    const replaced = await call(service, tokenId, "put_file", {
      file: { $result: second },
      path: "report.pdf",
      overwrite: true,
    })
    expect(replaced.structuredContent).toMatchObject({ replaced: true })
    expect(readFileSync(`${volume}/report.pdf`, "utf8")).toBe("second")

    mkdirSync(`${volume}/out`)
    const folder = await call(service, tokenId, "put_file", {
      file: { $result: second },
      path: "out",
      overwrite: true,
    })
    expect(codeOf(folder)).toBe("conflict")
    expect(textOf(folder)).toMatch(/is a folder/)
    expect(statSync(`${volume}/out`).isDirectory()).toBe(true)

    const notAFile = await call(service, tokenId, "get_file", { path: "out" })
    expect(notAFile.isError).toBe(true)
    expect(textOf(notAFile)).toMatch(/a folder/)
  })

  it.each([
    "../etc/passwd",
    "/etc/passwd",
    "/data",
    "a/../../b",
    "a;rm -rf x",
    "a$(id)",
  ])("refuses the name %j before anything connects", async (path) => {
    const { service, tokenId } = await launchedWithFiles()
    const id = await keep(tokenId)
    const before = docker.commands.length

    for (const [tool, args] of [
      ["put_file", { file: { $result: id }, path }],
      ["get_file", { path }],
    ] as const) {
      const refused = await call(service, tokenId, tool, args)
      expect(refused.isError).toBe(true)
      expect(codeOf(refused)).toBe("invalid_arguments")
    }

    expect(docker.commands.length).toBe(before)
  })

  it("refuses a file the token does not have before anything connects", async () => {
    const { service, tokenId } = await launchedWithFiles()
    const before = docker.commands.length
    const refused = await call(service, tokenId, "put_file", {
      file: { $result: "no-such-result" },
      path: "a.pdf",
    })
    expect(refused.isError).toBe(true)
    expect(docker.commands.length).toBe(before)
  })

  it("refuses a file larger than PCP keeps, either way", async () => {
    const { service, tokenId } = await launchedWithFiles()
    const big = Buffer.alloc(1024 * 1024 + 1, 1)
    const id = await keep(tokenId, big, "big.bin")
    useResourceConfig({ ...(await getResourceConfig()), fileMb: 1 })
    const before = docker.commands.length

    const put = await call(service, tokenId, "put_file", {
      file: { $result: id },
      path: "big.bin",
    })
    expect(put.isError).toBe(true)
    expect(textOf(put)).toMatch(/more than PCP copies at once/)
    expect(docker.commands.length).toBe(before)

    writeFileSync(`${docker.volumeDir("pcp-docs-data")}/out.bin`, big)
    const got = await call(service, tokenId, "get_file", { path: "out.bin" })
    expect(got.isError).toBe(true)
    expect(textOf(got)).toMatch(/larger than PCP keeps of one file/)

    // One past what PCP reads of the stream at all: cut off, not read whole.
    writeFileSync(
      `${docker.volumeDir("pcp-docs-data")}/huge.bin`,
      Buffer.alloc(2 * 1024 * 1024, 2),
    )
    const huge = await call(service, tokenId, "get_file", { path: "huge.bin" })
    expect(huge.isError).toBe(true)
    expect(textOf(huge)).toMatch(/larger than PCP keeps of one file/)
  })

  it("does not keep a file that holds a secret the service was given", async () => {
    const { service, tokenId } = await launchedWithFiles()
    writeFileSync(
      `${docker.volumeDir("pcp-docs-data")}/env.txt`,
      `API_KEY=${API_KEY}\n`,
    )
    const got = await call(service, tokenId, "get_file", { path: "env.txt" })
    expect(got.isError).toBe(true)
    expect(codeOf(got)).toBe("forbidden")
    expect(textOf(got)).not.toContain(API_KEY)
  })

  it("says when there is no such file", async () => {
    const { service, tokenId } = await launchedWithFiles()
    const got = await call(service, tokenId, "get_file", { path: "nope.pdf" })
    expect(got.isError).toBe(true)
    expect(codeOf(got)).toBe("not_found")
  })

  it("is refused by a service without a files folder", async () => {
    const { service, tokenId } = await launchedWithFiles(null)
    expect(service.tools.map((tool) => tool.name)).not.toContain("put_file")
    const id = await keep(tokenId)
    const before = docker.commands.length

    for (const [tool, args] of [
      ["put_file", { file: { $result: id }, path: "a.pdf" }],
      ["get_file", { path: "a.pdf" }],
    ] as const) {
      const refused = await call(service, tokenId, tool, args)
      expect(refused.isError).toBe(true)
      expect(codeOf(refused)).toBe("not_found")
      expect(textOf(refused)).toMatch(/has no files folder/)
    }

    expect(docker.commands.length).toBe(before)
  })
})

describe("an image update", { timeout: 30_000 }, () => {
  beforeEach(() => setup())
  afterEach(teardown)

  const NEWER = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`

  async function launchedWithToken() {
    const hostId = await pinnedHost()
    const result = await launchService(ctx, await launchInput(hostId), FAST)
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const resolved = (await resolveApiToken(token))!
    return {
      ...result,
      service: await getServer(ctx, result.id),
      tokenId: resolved.tokenId,
      resolved,
    }
  }

  function textOf(result: { content: unknown }): string {
    return (result.content as Array<{ text: string }>)[0]!.text
  }

  it("is looked for on the owner's click, changing nothing", async () => {
    const { service } = await launchedWithToken()
    const calls = docker.state().calls.length

    const found = await checkServiceImage(ctx, service.id, FAST)

    expect(found).toEqual({
      current: `ghcr.io/example/docs@${DIGEST}`,
      newest: NEWER,
      source: "ghcr.io/example/docs:latest",
      newer: true,
    })
    // A pull and a look at its digest; no container made again.
    const since = docker.state().calls.slice(calls)
    expect(since.map((call) => call[0])).toEqual(["pull", "image"])
    expect(docker.state().containers["pcp-docs"]!.image).toBe(
      `ghcr.io/example/docs@${DIGEST}`,
    )
  })

  it("is proposed by an assistant as a request showing both images, and made only once the owner agrees", async () => {
    const { service, tokenId } = await launchedWithToken()

    const asked = await runCall(
      ctx,
      service,
      "update",
      {},
      {
        ...PUBLIC,
        tokenId,
      },
    )

    expect(textOf(asked)).toMatch(/permissions\//)
    const row = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "service_change" },
    })
    expect(row.serverId).toBe(service.id)
    expect(openRequestTool(ctx, row)).toBe("update")
    const view = (await getPermissionView(ctx, row.id, PUBLIC))!
    expect(view.title).toBe("Update Docs service to a new image?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        `Image now: ghcr.io/example/docs@${DIGEST}`,
        `Image after: ${NEWER}`,
        "The newest ghcr.io/example/docs:latest, as Build box resolved it when the assistant asked",
      ]),
    )
    expect(view.decisions.map((decision) => decision.label)).toEqual([
      "Update it",
      "Not now",
    ])
    // Nothing changed yet.
    expect(docker.state().containers["pcp-docs"]!.image).toBe(
      `ghcr.io/example/docs@${DIGEST}`,
    )

    const done = await decidePermission(ctx, row.id, "allow_once", PUBLIC)

    expect(done.isError).not.toBe(true)
    expect(textOf(done)).toMatch(/now runs ghcr\.io\/example\/docs@sha256:b+/)
    expect(docker.state().containers["pcp-docs"]!.image).toBe(NEWER)
    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: service.id },
    })
    expect(JSON.parse(openServiceSpec(ctx, spec).definition).image).toBe(NEWER)
  })

  it("takes a digest an assistant names in the same repository, and refuses another", async () => {
    const { service, tokenId } = await launchedWithToken()
    const named = `sha256:${"c".repeat(64)}`

    await runCall(
      ctx,
      service,
      "update",
      { digest: named },
      {
        ...PUBLIC,
        tokenId,
      },
    )
    const row = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "service_change" },
    })
    expect((await getPermissionView(ctx, row.id, PUBLIC))!.lines).toEqual(
      expect.arrayContaining([
        `Image after: ghcr.io/example/docs@${named}`,
        "A digest the assistant named, in the same repository",
      ]),
    )

    const wrong = await runCall(
      ctx,
      service,
      "update",
      { digest: "latest" },
      {
        ...PUBLIC,
        tokenId,
      },
    )
    expect(wrong.isError).toBe(true)
    expect(textOf(wrong)).toMatch(/digest/)
  })

  it("asks nothing when the service runs the newest already", async () => {
    const { service, tokenId } = await launchedWithToken()
    docker.update((state) => {
      state.digest = DIGEST
    })

    const answer = await runCall(
      ctx,
      service,
      "update",
      {},
      {
        ...PUBLIC,
        tokenId,
      },
    )

    expect(textOf(answer)).toMatch(/already runs .*nothing to update/)
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("updates nothing when the definition changed since the owner was asked", async () => {
    const { service, tokenId } = await launchedWithToken()
    await runCall(
      ctx,
      service,
      "update",
      { digest: `sha256:${"c".repeat(64)}` },
      {
        ...PUBLIC,
        tokenId,
      },
    )
    const row = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "service_change" },
    })
    // The owner updated it in the meantime.
    await updateService(ctx, service.id, FAST)

    const done = await decidePermission(ctx, row.id, "allow_once", PUBLIC)

    expect(done.isError).toBe(true)
    expect(textOf(done)).toMatch(/changed since this was asked/)
    expect(docker.state().containers["pcp-docs"]!.image).toBe(NEWER)
  })

  describe("through the gateway, at the tool's level", () => {
    /** The gateway as the token meets it with update at `level`. */
    async function connected(
      {
        resolved,
        service,
      }: Pick<
        Awaited<ReturnType<typeof launchedWithToken>>,
        "resolved" | "service"
      >,
      level: ToolLevel,
    ) {
      await setToolAccess(ctx, resolved.tokenId, service.id, "update", level)
      const scope: GatewayScope = { ...resolved, ...PUBLIC, runCode: true }
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
        serverSide,
      )
      const client = new Client({ name: "test", version: "1.0.0" })
      await client.connect(clientSide)
      const read = (answer: { content: unknown; isError?: boolean }) => ({
        isError: answer.isError === true,
        text: textOf(answer),
      })

      return {
        update: async (args: Record<string, unknown> = {}) =>
          read(
            await client.callTool({
              name: "execute_destructive",
              arguments: {
                call_handle: await catalogueHandle(
                  scope,
                  service.slug,
                  "update",
                ),
                arguments: args,
              },
            }),
          ),
        program: async () =>
          read(
            await client.callTool({
              name: "run_destructive",
              arguments: {
                code: `return await pcp.call("${service.slug}", "update", {})`,
              },
            }),
          ),
        check: async (id: string) =>
          read(await client.callTool(entryCall("check_permission", { id }))),
      }
    }

    const image = () => docker.state().containers["pcp-docs"]!.image
    const requests = () =>
      db().permissionRequest.findMany({ orderBy: { createdAt: "asc" } })

    it.each(["ask", "agent", "allowed"] as const)(
      "asks the owner once at %s, and their yes updates it once",
      async (level) => {
        const launched = await launchedWithToken()
        const { update, check } = await connected(launched, level)

        const asked = await update()
        expect(asked.text).toMatch(/Not done yet/)
        expect(asked.text).toContain(NEWER)
        // Made again while it waits, the call names the request to check.
        const again = (await update()).text
        const rows = await requests()
        expect(rows.map((row) => row.kind)).toEqual(["service_change"])
        const id = rows[0]!.id
        expect(asked.text).toContain(id)
        expect(again).toContain(`waiting for their answer`)
        expect(again).toContain(`check_permission with id "${id}"`)
        expect(image()).toBe(`ghcr.io/example/docs@${DIGEST}`)

        const done = await decidePermission(ctx, id, "allow_once", PUBLIC)
        expect(done.isError).not.toBe(true)
        expect(image()).toBe(NEWER)
        expect((await check(id)).text).toMatch(/now runs .*sha256:b+/)

        // The answer is used up: another yes does nothing, nor does the same
        // call.
        const runs = () =>
          docker.state().calls.filter((call) => call[0] === "run").length
        const before = runs()
        await decidePermission(ctx, id, "allow_once", PUBLIC)
        expect((await update()).text).toMatch(/The owner allowed it and it ran/)
        expect(runs()).toBe(before)
        expect(await requests()).toHaveLength(1)
      },
    )

    it("asks once from a program too, which stops there", async () => {
      const launched = await launchedWithToken()
      const { program } = await connected(launched, "ask")

      expect((await program()).text).toMatch(/permissions\//)
      expect((await requests()).map((row) => row.kind)).toEqual([
        "service_change",
      ])
    })

    it("refuses a blocked one before anything reaches the SSH server or the owner", async () => {
      const launched = await launchedWithToken()
      const { update } = await connected(launched, "blocked")
      const calls = docker.state().calls.length

      const refused = await update()

      expect(refused.isError).toBe(true)
      expect(refused.text).toMatch(/blocked/)
      expect(docker.state().calls).toHaveLength(calls)
      expect(await requests()).toEqual([])
    })

    it("changes nothing when the owner declines", async () => {
      const launched = await launchedWithToken()
      const { update, check } = await connected(launched, "ask")
      await update()
      const { id } = (await requests())[0]!

      await decidePermission(ctx, id, "decline", PUBLIC)

      expect((await check(id)).text).toMatch(/declined|said no/i)
      expect(image()).toBe(`ghcr.io/example/docs@${DIGEST}`)
    })

    it("updates only to the image shown, also when the tag moved on since", async () => {
      const launched = await launchedWithToken()
      const { update } = await connected(launched, "ask")
      await update()
      const { id } = (await requests())[0]!
      docker.update((state) => {
        state.digest = `sha256:${"c".repeat(64)}`
      })

      await decidePermission(ctx, id, "allow_once", PUBLIC)

      expect(image()).toBe(NEWER)
    })

    it("still asks about the service's other tools first", async () => {
      const { service, tokenId } = await launchedWithToken()
      await setToolAccess(ctx, tokenId, service.id, "restart", "ask")
      const served = (
        await loadGatewayServers({ ctx, tokenId, serverIds: null })
      ).find((entry) => entry.id === service.id)!
      const level = (name: string) =>
        served.tools.find((tool) => tool.name === name)!.access

      expect(level("restart")).toBe("ask")
      expect(level("update")).toBe("allowed")
    })
  })
})

describe("a service built from a repository", { timeout: 60_000 }, () => {
  beforeEach(() => setup())
  afterEach(teardown)

  const COMMIT = "a".repeat(40)
  const BUILT = `sha256:${"d".repeat(64)}`

  function built(change: Record<string, unknown> = {}) {
    return definition({
      image: undefined,
      source: undefined,
      build: {
        repository: "kaperkunde/docs-server",
        commit: COMMIT,
        containerfile: "deploy/Containerfile",
        context: ".",
        args: [{ name: "VERSION", value: "1.2 beta" }],
        ...change,
      },
    })
  }

  function repository(links: Record<string, string> = {}) {
    docker.update((state) => {
      state.tarball = fakeRepositoryTarball(
        docker.dir,
        {
          "deploy/Containerfile": "FROM scratch\nCOPY app /app\n",
          "app/main.py": "print('docs')\n",
        },
        { links },
      )
    })
  }

  it("builds the image on the SSH server at the commit, and never pulls it", async () => {
    const hostId = await pinnedHost()
    repository()

    const launched = await launchService(
      ctx,
      await launchInput(hostId, { definition: built() }),
      FAST,
    )

    const state = docker.state()
    expect(state.downloads).toEqual([
      expect.objectContaining({
        program: "curl",
        url: `https://codeload.github.com/kaperkunde/docs-server/tar.gz/${COMMIT}`,
      }),
    ])
    expect(state.downloads[0]!.args).toEqual(
      expect.arrayContaining(["--proto", "=https"]),
    )
    expect(state.builds).toHaveLength(1)
    expect(state.builds[0]).toMatchObject({
      containerfile: "FROM scratch\nCOPY app /app\n",
      tag: "localhost/pcp-docs-server:aaaaaaaaaaaa",
      buildArgs: ["VERSION=1.2 beta"],
    })
    expect(state.builds[0]!.contextFiles).toEqual([
      "app/main.py",
      "deploy/Containerfile",
    ])
    expect(state.calls.some((call) => call[0] === "pull")).toBe(false)
    expect(state.containers["pcp-docs"]!.image).toBe(BUILT)
    // The folder it built in is gone.
    expect(docker.leftovers()).toEqual([])

    const spec = await db().serviceSpec.findUniqueOrThrow({
      where: { serverId: launched.id },
    })
    expect(JSON.parse(openServiceSpec(ctx, spec).definition).image).toBe(
      `localhost/pcp-docs-server@${BUILT}`,
    )
    expect((await readServiceStatus(ctx, launched.id, PUBLIC)).upToDate).toBe(
      true,
    )
  })

  it("downloads with wget when the login has no curl, and says when it has neither", async () => {
    const hostId = await pinnedHost()
    repository()
    docker.withoutDownloader("curl")

    const first = await launchService(
      ctx,
      await launchInput(hostId, { definition: built() }),
      FAST,
    )
    expect(docker.state().downloads[0]!.program).toBe("wget")
    const definitionId = (await getServer(ctx, first.id)).definitionId!

    docker.withoutDownloader("wget")
    // Another of the definition: the image is there, so nothing is built.
    await launchService(
      ctx,
      await launchInput(hostId, {
        name: "Docs two",
        definition: undefined,
        definitionId,
      }),
      FAST,
    )
    expect(docker.state().downloads).toHaveLength(1)
    expect(docker.state().builds).toHaveLength(1)

    docker.update((state) => {
      state.images = []
    })
    await expect(
      launchService(
        ctx,
        await launchInput(hostId, {
          name: "Docs three",
          definition: undefined,
          definitionId,
        }),
        FAST,
      ),
    ).rejects.toThrow(/Neither curl nor wget is installed/)
  })

  it("refuses a Containerfile or folder that leads out of the repository", async () => {
    const hostId = await pinnedHost()
    repository({ "deploy/outside": "/etc", linked: "/" })

    await expect(
      launchService(
        ctx,
        await launchInput(hostId, {
          definition: built({ containerfile: "deploy/outside/passwd" }),
        }),
        FAST,
      ),
    ).rejects.toThrow(/leads out of the repository/)
    await expect(
      launchService(
        ctx,
        await launchInput(hostId, { definition: built({ context: "linked" }) }),
        FAST,
      ),
    ).rejects.toThrow(/leads out of the repository/)
    await expect(
      launchService(
        ctx,
        await launchInput(hostId, {
          definition: built({ containerfile: "Dockerfile" }),
        }),
        FAST,
      ),
    ).rejects.toThrow(/There is no Dockerfile in the repository/)
    expect(docker.state().builds).toEqual([])
    expect(docker.leftovers()).toEqual([])
    expect(await db().serviceSpec.count()).toBe(0)
  })

  it("removes an image larger than PCP keeps, and says so", async () => {
    const hostId = await pinnedHost()
    repository()
    docker.update((state) => {
      state.imageSize = 9 * 1024 * 1024 * 1024
    })

    await expect(
      launchService(
        ctx,
        await launchInput(hostId, { definition: built() }),
        FAST,
      ),
    ).rejects.toThrow(/more than the 8 GB PCP keeps/)
    expect(docker.state().imagesRemoved).toEqual([BUILT])
    expect(docker.state().containers).toEqual({})
  })

  it("updates to a new commit on the owner's word, and builds again an image that is gone", async () => {
    const hostId = await pinnedHost()
    repository()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, { definition: built() }),
      FAST,
    )
    const next = "b".repeat(40)
    docker.update((state) => {
      state.buildId = "e".repeat(64)
    })

    const result = await updateService(ctx, launched.id, FAST, {
      commit: next,
    })

    expect(result).toMatchObject({
      image: `localhost/pcp-docs-server@sha256:${"e".repeat(64)}`,
      changed: true,
    })
    expect(docker.state().downloads.at(-1)!.url).toMatch(new RegExp(`${next}$`))
    expect(docker.state().containers["pcp-docs"]!.image).toBe(
      `sha256:${"e".repeat(64)}`,
    )
    const definitionNow = (await serviceView(ctx, launched.id)).definition
    expect(definitionNow.build?.commit).toBe(next)

    // The image pruned on the SSH server: made again from the same commit.
    docker.update((state) => {
      state.images = []
      state.buildId = "9".repeat(64)
    })
    await runServiceAction(ctx, launched.id, "restart", FAST)
    await updateService(ctx, launched.id, FAST)
    expect(docker.state().containers["pcp-docs"]!.image).toBe(
      `sha256:${"9".repeat(64)}`,
    )
    await expect(
      updateService(ctx, launched.id, FAST, { commit: "main" }),
    ).rejects.toThrow(/40 hex digits/)
  })

  it("is not proposed for an update by an assistant", async () => {
    const hostId = await pinnedHost()
    repository()
    const launched = await launchService(
      ctx,
      await launchInput(hostId, { definition: built() }),
      FAST,
    )
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const tokenId = (await resolveApiToken(token))!.tokenId

    const answer = await runCall(
      ctx,
      await getServer(ctx, launched.id),
      "update",
      {},
      { ...PUBLIC, tokenId },
    )

    expect(answer.isError).toBe(true)
    expect((answer.content as Array<{ text: string }>)[0]!.text).toMatch(
      /only the owner updates it, to a new commit/,
    )
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("a tunnel to a service", () => {
  const publish = {
    address: "0.0.0.0",
    ports: [{ container: 5001, host: 8001 }],
  }

  it("opens a channel to the SSH server's loopback, at a published port only", async () => {
    const opened: string[] = []
    const dial = serviceDial(publish, "box.lan", async (address, port) => {
      opened.push(`${address}:${port}`)
      return {} as never
    })

    await dial("127.0.0.1", 8001)
    await dial("box.lan", 8001)
    await dial("localhost", 8001)
    expect(opened).toEqual([
      "127.0.0.1:8001",
      "127.0.0.1:8001",
      "127.0.0.1:8001",
    ])

    await expect(dial("127.0.0.1", 22)).rejects.toThrow(/not 127.0.0.1:22/)
    await expect(dial("10.0.0.5", 8001)).rejects.toThrow(/only the ports/)
    await expect(dial("metadata.google.internal", 80)).rejects.toThrow()
    expect(opened).toHaveLength(3)
  })

  it("goes to the address the ports are bound to when that is one of the SSH server's", async () => {
    const opened: string[] = []
    const dial = serviceDial(
      { ...publish, address: "192.168.1.5" },
      "box.lan",
      async (address, port) => {
        opened.push(`${address}:${port}`)
        return {} as never
      },
    )

    await dial("192.168.1.5", 8001)
    expect(opened).toEqual(["192.168.1.5:8001"])
  })
})

describe("web_search through a service of the owner's (SearXNG)", () => {
  const SEARXNG: ServiceDefinitionInput = {
    image: `docker.io/searxng/searxng@${DIGEST}`,
    source: "docker.io/searxng/searxng:latest",
    ports: [{ container: 8080 }],
    env: [],
    volumes: [],
    health: { kind: "http", port: 8080, path: "/healthz" },
    registers: { kind: "none" },
  }
  const RESULTS = JSON.stringify({
    results: [{ title: "PCP", url: "https://pcp.gg/", content: "A gateway" }],
  })

  async function searxng(): Promise<string> {
    const hostId = await pinnedHost()
    answers["/healthz"] = { status: 200, body: "OK" }
    answers["/search"] = { status: 200, body: RESULTS }
    const launched = await launchService(
      ctx,
      {
        name: "Search",
        description: "A private search.",
        hostId,
        definition: SEARXNG,
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 8080, host: httpPort }],
        },
        env: {},
      },
      FAST,
    )
    forgetSearches()
    return launched.id
  }

  const input = { query: "pcp gateway" }
  const prepare = (
    c: VaultContext,
    config: Parameters<typeof webSearchProvider>[1],
  ) => webSearchProvider(c, config, PUBLIC.publicUrl)

  beforeEach(() => setup())
  afterEach(teardown)

  it("answers results through the SSH connection, at the health check's port", async () => {
    const id = await searxng()
    const config = await checkWebSearchConfig(ctx, {
      provider: "searxng",
      secretId: null,
      service: id,
    })
    const prepared = await prepare(ctx, config)

    expect(config).toEqual({ provider: "searxng", secretId: null, service: id })
    expect(prepared.label).toBe("Search service")
    expect(prepared.base).toBe(`http://127.0.0.1:${httpPort}`)
    expect(prepared.host).toBe(`service.${id}`)

    const before = ssh.forwards.length
    const outcome = await runWebSearch(ctx, input, {
      prepare,
      config,
      publicUrl: PUBLIC.publicUrl,
    })

    expect(outcome).toMatchObject({
      type: "results",
      provider: "Search service",
      cached: false,
      results: [{ title: "PCP", url: "https://pcp.gg/" }],
    })
    expect(ssh.forwards.length).toBeGreaterThan(before)
  })

  it("starts a service left running when it finds it stopped, and searches again", async () => {
    const id = await searxng()
    const config = { provider: "searxng", secretId: null, service: id } as const
    docker.update((state) => {
      state.containers["pcp-search"]!.state = "exited"
    })

    const outcome = await runWebSearch(ctx, input, {
      prepare,
      config,
      publicUrl: PUBLIC.publicUrl,
    })

    expect(outcome).toMatchObject({ type: "results" })
    expect(docker.state().calls).toContainEqual(["start", "pcp-search"])
  }, 30_000)

  it("leaves one stopped through PCP stopped", async () => {
    const id = await searxng()
    const config = { provider: "searxng", secretId: null, service: id } as const
    await runServiceAction(ctx, id, "stop", FAST)

    const prepared = await prepare(ctx, config)
    const answer = await requestSearch(
      prepared,
      { query: "pcp", limit: 3 },
      AbortSignal.timeout(10_000),
    )

    expect(answer).toMatchObject({ kind: "failed", unreached: true })
    expect(docker.state().calls).not.toContainEqual(["start", "pcp-search"])
    expect(docker.state().containers["pcp-search"]!.state).toBe("exited")
  })

  it("refuses a service that is not the owner's, or not a service", async () => {
    const id = await searxng()
    const hostId = (await db().serviceSpec.findFirstOrThrow()).hostId!

    await expect(
      checkWebSearchConfig(ctx, {
        provider: "searxng",
        secretId: null,
        service: "no-such-service",
      }),
    ).rejects.toThrow(/Choose one of your services/)
    await expect(
      checkWebSearchConfig(ctx, {
        provider: "searxng",
        secretId: null,
        service: hostId,
      }),
    ).rejects.toThrow(/Choose one of your services/)
    await expect(
      checkWebSearchConfig(ctx, {
        provider: "searxng",
        secretId: null,
        service: "",
      }),
    ).rejects.toThrow(/Choose one of your services/)
    expect(id).not.toBe(hostId)
  })

  it("is refused before it connects when the SSH server's host key is not pinned", async () => {
    const id = await searxng()
    await forgetSshHostKey(
      ctx,
      (await db().serviceSpec.findFirstOrThrow()).hostId!,
    )
    await expect(
      prepare(ctx, { provider: "searxng", secretId: null, service: id }),
    ).rejects.toThrow(/has not pinned/)
  })
})

describe("a change an assistant proposes", { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await setup()
    // The published port moves in these.
    anyPort = true
  })
  afterEach(teardown)

  const NEW_PORT = 18_044

  async function launched(change: Partial<ServiceLaunchInput> = {}) {
    const result = await launchService(
      ctx,
      await launchInput(await pinnedHost(), change),
      FAST,
    )
    const service = await getServer(ctx, result.id)
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      manageEndpoints: true,
    })
    const scope: GatewayScope = {
      ...(await resolveApiToken(token))!,
      ...PUBLIC,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)

    return {
      ...result,
      service,
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const answer = await client.callTool(
          entryCall(name, {
            server: service.slug,
            ...(name === "change_service" ? { reason: "It is needed." } : {}),
            ...args,
          }),
        )
        return {
          isError: answer.isError === true,
          text: (answer.content as Array<{ text: string }>)[0]!.text,
        }
      },
    }
  }

  const waiting = async () =>
    (
      await db().permissionRequest.findFirstOrThrow({
        where: { kind: "service_change", status: "pending" },
      })
    ).id

  const container = () => docker.state().containers["pcp-docs"]

  it("reads how it is set up, with no value in it", async () => {
    const { call } = await launched({
      definition: definition({
        env: [
          { name: "API_KEY", required: true },
          { name: "REGION", plain: true },
        ],
      }),
      values: { REGION: "somewhere-typed" },
    })

    const told = await call("get_service")

    expect(told.isError).toBe(false)
    const read = JSON.parse(told.text)
    expect(read).toMatchObject({
      container_ports: [5001],
      published: {
        address: "127.0.0.1",
        ports: [{ container: 5001, host: httpPort, picked_by_pcp: false }],
      },
      volumes: [{ name: "data", path: "/data" }],
      bound: [
        { name: "API_KEY", takes: "secret", secret: "docs-key" },
        { name: "REGION", takes: "typed_value" },
      ],
    })
    expect(told.text).not.toContain("somewhere-typed")
    expect(told.text).not.toContain(API_KEY)
  })

  it("publishes it elsewhere once the owner agrees, and what it registered follows", async () => {
    const { call, id, registeredId } = await launched()
    const calls = docker.state().calls.length

    const told = await call("change_service", {
      publish_ports: [{ container: 5001, host: NEW_PORT }],
    })

    expect(told.text).toMatch(/permissions\//)
    // Which endpoint it registered is the owner's to read.
    expect(told.text).not.toContain("which it registered")
    const request = await waiting()
    const view = (await getPermissionView(ctx, request, PUBLIC))!
    expect(view.serverId).toBe(id)
    expect(view.tool).toBe("change_service")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        `Published now: ${httpPort} → 5001, on 127.0.0.1`,
        `Published after: ${NEW_PORT} → 5001, on 127.0.0.1 (the SSH server's own loopback)`,
        "The assistant says: It is needed.",
      ]),
    )
    expect(view.full).toBeNull()
    expect(view.decisions.map((decision) => decision.label)).toEqual([
      "Change it",
      "Not now",
    ])
    expect(docker.state().calls.length).toBe(calls)

    const done = await decidePermission(ctx, request, "allow_once", PUBLIC)

    expect(done.isError).not.toBe(true)
    expect(container()!.publish).toEqual([`127.0.0.1:${NEW_PORT}:5001`])
    expect(container()!.volumes).toEqual(["pcp-docs-data:/data"])
    expect((await getServer(ctx, registeredId!)).url).toBe(
      `http://127.0.0.1:${NEW_PORT}`,
    )
  })

  it("changes its variables and volumes as shown, and shows the definition whole", async () => {
    const { call, id } = await launched()
    await createSecret(ctx, {
      name: "extra-key",
      value: "extra-value-9876",
      anywhere: true,
    })

    await call("change_service", {
      variables: [
        { name: "API_KEY", required: true },
        { name: "EXTRA", required: true },
        { name: "TOKEN", generated: true },
      ],
      env_secrets: [{ name: "EXTRA", secret: "extra-key" }],
      volumes: [{ name: "cache", path: "/cache" }],
    })
    const request = await waiting()
    const view = (await getPermissionView(ctx, request, PUBLIC))!

    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Variable LOG_LEVEL: taken out",
        "Variable EXTRA: new, a secret of yours, required",
        'EXTRA takes after: your secret "extra-key"',
        "Volumes now: data at /data",
        "Volumes after: cache at /cache",
        "The service no longer sees what is in data. PCP deletes none of it: it stays on Build box as pcp-docs-data",
      ]),
    )
    expect(view.full!.map((part) => part.label)).toEqual([
      "Its definition after",
      "Its definition now",
    ])

    const done = await decidePermission(ctx, request, "allow_once", PUBLIC)

    expect(done.isError).not.toBe(true)
    expect(container()!.volumes).toEqual(["pcp-docs-cache:/cache"])
    const env = (await loadService(ctx, id)).env
    expect(Object.keys(env).sort()).toEqual(["API_KEY", "EXTRA", "TOKEN"])
    expect(everythingSent()).not.toContain("extra-value-9876")
    // The one PCP made goes with the variable.
    await call("change_service", {
      variables: [{ name: "API_KEY", required: true }],
    })
    await decidePermission(ctx, await waiting(), "allow_once", PUBLIC)
    expect(await db().secret.count({ where: { kind: "generated" } })).toBe(0)
  })

  describe("a folder of its SSH server", () => {
    // Not in the system's temporary folder, which no service is given.
    let root: string
    let media: string

    beforeEach(() => {
      root = realpathSync(
        mkdtempSync(path.join(process.cwd(), "node_modules", "pcp-folders-")),
      )
      media = path.join(root, "My media")
      mkdirSync(path.join(media, "films"), { recursive: true })
      writeFileSync(path.join(media, "films", "one.mkv"), "the film")
    })

    afterEach(() => rmSync(root, { recursive: true, force: true }))

    /** One folder at /media, beside the volume at /data. */
    const given = (access: "read" | "write" = "write") => ({
      folders: [{ folder: media, path: "/media", access }],
      runAsLogin: false,
    })
    const mounted = () => `type=bind,source=${media},target=/media`
    const untouched = () =>
      expect(readFileSync(path.join(media, "films", "one.mkv"), "utf8")).toBe(
        "the film",
      )

    it("is mounted beside its volume, kept by an update, and left alone when the service goes", async () => {
      const { id } = await launched({ folders: given() })
      expect(container()!.mounts).toEqual([mounted()])
      expect(container()!.volumes).toEqual(["pcp-docs-data:/data"])

      await updateService(ctx, id, FAST)
      expect(container()!.image).toMatch(/@sha256:b+$/)
      expect(container()!.mounts).toEqual([mounted()])
      expect(container()!.volumes).toEqual(["pcp-docs-data:/data"])

      await removeService(ctx, id, { volumes: true, registered: true }, PUBLIC)
      expect(docker.state().volumesRemoved).toEqual(["pcp-docs-data"])
      untouched()
    })

    it("is given on an assistant's proposal only once the owner agrees to exactly that", async () => {
      const { call, id } = await launched()

      await call("change_service", { folders: given("read").folders })
      const request = await waiting()
      const view = (await getPermissionView(ctx, request, PUBLIC))!
      expect(view.lines).toEqual(
        expect.arrayContaining([
          "Folders of Build box now: none",
          `Folders of Build box after: ${media} at /media, read only`,
        ]),
      )
      expect(container()!.mounts).toEqual([])

      const done = await decidePermission(ctx, request, "allow_once", PUBLIC)
      expect(done.isError).not.toBe(true)
      expect(container()!.mounts).toEqual([`${mounted()},readonly`])
      expect(JSON.parse((await call("get_service")).text)).toMatchObject({
        folders: given("read").folders,
        run_as_login: false,
      })

      // To change files there is asked again, also for the same folder, and
      // not made once the owner changed the folders since.
      await call("change_service", { folders: given().folders })
      expect(container()!.mounts).toEqual([`${mounted()},readonly`])
      await setServiceFolders(ctx, id, { folders: [], runAsLogin: false }, FAST)
      const late = await decidePermission(
        ctx,
        await waiting(),
        "allow_once",
        PUBLIC,
      )
      expect(late.isError).toBe(true)
      expect(container()!.mounts).toEqual([])
    })

    it("is refused before the container that runs is touched: missing, behind a link, or with a volume of the image's in it", async () => {
      const { id } = await launched()
      const link = path.join(root, "link")
      symlinkSync(media, link)
      const calls = docker.state().calls.length
      const give = (folder: string) =>
        setServiceFolders(
          ctx,
          id,
          {
            folders: [{ folder, path: "/media", access: "write" }],
            runAsLogin: false,
          },
          FAST,
        )

      await expect(give(path.join(root, "gone"))).rejects.toThrow(
        /no folder .*gone .*PCP makes none/,
      )
      await expect(give(link)).rejects.toThrow(
        new RegExp(`is a link, or behind one.*${media}`),
      )
      await expect(give(path.join(link, "films"))).rejects.toThrow(/link/)
      await expect(give("/etc/ssh")).rejects.toThrow(/machine's own system/)
      docker.update((state) => {
        state.imageVolumes = { "/media/config": {} }
      })
      await expect(give(media)).rejects.toThrow(/volume of its own/)

      expect(
        docker
          .state()
          .calls.slice(calls)
          .filter((call) => ["rm", "run", "stop"].includes(call[0]!)),
      ).toEqual([])
      expect((await loadService(ctx, id)).folders.folders).toEqual([])
      untouched()
    })

    it("is looked at again before a start, when it may lead elsewhere since", async () => {
      const { id } = await launched({ folders: given() })
      await runServiceAction(ctx, id, "stop", FAST)
      rmSync(media, { recursive: true })
      symlinkSync("/etc", media)

      await expect(runServiceAction(ctx, id, "start", FAST)).rejects.toThrow(
        /is a link/,
      )
      expect(container()!.state).toBe("exited")
    })

    it("runs as the login's user when the owner says so, with Docker and with Podman", async () => {
      const asLogin = { ...given(), runAsLogin: true }
      const root = process.getuid!() === 0
      await launched({ folders: asLogin })
      expect(container()!.confined).toEqual([
        `--user ${process.getuid!()}:${process.getgid!()}`,
      ])

      await teardown()
      await setup("podman")
      anyPort = true
      await launched({ folders: asLogin })
      expect(container()!.confined).toEqual([
        root ? "--user 0:0" : "--userns keep-id",
      ])
      expect(container()!.mounts).toEqual([mounted()])
    })

    it("travels in an export with the service", async () => {
      const { id } = await launched({ folders: given() })
      const { payload } = await readExport(
        await exportVault(ctx, "export password 123"),
        "export password 123",
      )
      expect(JSON.stringify(payload)).not.toContain(media)
      await restoreExport(
        payload,
        { into: "vault", ctx },
        { restoreHostSettings: false },
      )
      expect((await loadService(ctx, id)).folders).toEqual(given())
    })
  })

  it("asks to also allow a secret outside its scope, for the server it registered too", async () => {
    const { call, id, registeredId } = await launched({
      definition: definition({ registers: MCP_WITH_AUTH }),
    })
    const { id: secretId } = await createSecret(ctx, {
      name: "scoped",
      value: "scoped-value-4321",
      anywhere: false,
    })

    await call("change_service", {
      env_secrets: [{ name: "API_KEY", secret: "scoped" }],
    })
    const request = await waiting()
    const { alsoAllows } = (await getPermissionView(ctx, request, PUBLIC))!
    expect(alsoAllows.map((also) => also.consumerId)).toEqual([
      id,
      registeredId,
    ])

    expect(
      (await decidePermission(ctx, request, "allow_once", PUBLIC)).isError,
    ).toBe(true)
    expect(Object.values((await loadService(ctx, id)).env)).not.toContain(
      secretId,
    )

    const done = await decidePermission(ctx, request, "allow_once", {
      ...PUBLIC,
      alsoAllow: alsoAllows.map((also) => also.key),
    })
    expect(done.isError).not.toBe(true)
    expect((await getServer(ctx, registeredId!)).authSecretId).toBe(secretId)
  })

  it("puts back what it had when the change does not come up", async () => {
    const { id, registeredId } = await launched()
    const before = await loadService(ctx, id)
    const ask = (await prepareServiceSettings(ctx, id, {
      server: before.server.slug,
      publish_ports: [{ container: 5001, host: NEW_PORT }],
      variables: [
        { name: "API_KEY", required: true },
        { name: "TOKEN", generated: true },
      ],
      reason: "It is needed.",
    }))!
    // Something else holds the port on the SSH server.
    docker.update((state) => {
      state.busyPorts = [NEW_PORT]
    })

    await expect(changeService(ctx, id, ask.change, FAST)).rejects.toThrow(
      /The change was not made\. PCP put back what Docs service had .* running as before/,
    )

    const after = await loadService(ctx, id)
    expect(after.definition).toEqual(before.definition)
    expect(after.publish).toEqual(before.publish)
    expect(after.env).toEqual(before.env)
    expect(container()!.publish).toEqual([`127.0.0.1:${httpPort}:5001`])
    expect(container()!.state).toBe("running")
    expect((await getServer(ctx, registeredId!)).url).toBe(
      `http://127.0.0.1:${httpPort}`,
    )
    expect(await db().secret.count({ where: { kind: "generated" } })).toBe(0)
  })

  it("puts it back, stopped if it was, when it comes up unhealthy", async () => {
    const { id, registeredId } = await launched()
    await runServiceAction(ctx, id, "stop", FAST)
    const { server } = await loadService(ctx, id)
    const ask = (await prepareServiceSettings(ctx, id, {
      server: server.slug,
      publish_ports: [{ container: 5001, host: NEW_PORT }],
      reason: "It is needed.",
    }))!
    expect(ask.shown.lines).toContain(
      "You stopped it: this change starts it again",
    )
    // Nothing answers at the new port.
    anyPort = false

    await expect(changeService(ctx, id, ask.change, FAST)).rejects.toThrow(
      /stopped as before[\s\S]*did not become healthy/,
    )

    const after = await loadService(ctx, id)
    expect(after.intent).toBe("stopped")
    expect(container()!.state).toBe("exited")
    expect((await getServer(ctx, registeredId!)).url).toBe(
      `http://127.0.0.1:${httpPort}`,
    )
  })

  it("changes nothing once the service moved since the owner was asked", async () => {
    const { call, id } = await launched()
    await call("change_service", {
      publish_ports: [{ container: 5001, host: NEW_PORT }],
    })
    await updateService(ctx, id, FAST)

    const done = await decidePermission(
      ctx,
      await waiting(),
      "allow_once",
      PUBLIC,
    )

    expect(done.isError).toBe(true)
    expect(JSON.stringify(done.content)).toMatch(/changed since this was asked/)
    expect(container()!.publish).toEqual([`127.0.0.1:${httpPort}:5001`])
  })

  describe("the secret header of the MCP server it registered", () => {
    const AUTH = MCP_WITH_AUTH.auth
    const mcp = (change: Partial<ServiceDefinitionInput> = {}) => ({
      definition: definition({ registers: MCP, ...change }),
    })
    /** The owner's yes, the secret's scope ticked. */
    const agree = async () => {
      const request = await waiting()
      const { alsoAllows } = (await getPermissionView(ctx, request, PUBLIC))!

      return decidePermission(ctx, request, "allow_once", {
        ...PUBLIC,
        alsoAllow: alsoAllows.map((also) => also.key),
      })
    }
    const remakes = (from: number) =>
      docker
        .state()
        .calls.slice(from)
        .filter((call) => ["rm", "run", "stop"].includes(call[0]!))

    it("is added with the container left as it is, its server the same one", async () => {
      const { call, id, registeredId } = await launched(mcp())
      // Its tools were read without one; now it asks for it.
      mcpAuthorization = `Bearer ${API_KEY}`
      const before = await getServer(ctx, registeredId!)
      const was = await loadService(ctx, id)
      const calls = docker.state().calls.length
      const servers = await db().mcpServer.count()
      expect(JSON.parse((await call("get_service")).text).mcp_auth).toBeNull()

      const told = await call("change_service", {
        mcp_auth: { env: "API_KEY" },
      })
      expect(told.text).toMatch(/permissions\//)
      expect(told.text).not.toContain("PCP sends its MCP server now")
      const request = await waiting()
      const view = (await getPermissionView(ctx, request, PUBLIC))!
      expect(view.title).toBe("Change how PCP signs in to Docs service?")
      expect(view.lines).toEqual(
        expect.arrayContaining([
          "PCP sends its MCP server now: no secret",
          "PCP sends its MCP server after: what API_KEY takes, in Authorization as Bearer {{secret}}, with every call to /mcp on its port 5001",
          'API_KEY takes: your secret "docs-key"',
        ]),
      )
      expect((await getServer(ctx, registeredId!)).authType).toBe("none")

      // The service has the secret; the server it registered does not yet.
      expect(view.alsoAllows.map((also) => also.consumerId)).toEqual([
        registeredId,
      ])
      const done = await agree()

      expect(done.isError, JSON.stringify(done.content)).not.toBe(true)
      expect(JSON.stringify(done)).not.toContain(API_KEY)
      const after = await getServer(ctx, registeredId!)
      expect(after).toMatchObject({
        id: before.id,
        slug: before.slug,
        url: before.url,
        status: "ok",
        authType: "header",
        authHeaderName: AUTH.header,
        authValueTemplate: AUTH.template,
        authSecretId: was.env.API_KEY,
      })
      expect(after.tools.map((tool) => tool.id)).toEqual(
        before.tools.map((tool) => tool.id),
      )
      expect(await db().mcpServer.count()).toBe(servers)
      const now = await loadService(ctx, id)
      expect(now.definition).toEqual({
        ...was.definition,
        registers: MCP_WITH_AUTH,
      })
      expect(now.publish).toEqual(was.publish)
      expect(remakes(calls)).toEqual([])
      expect(mcpSeen.at(-1)).toBe(`Bearer ${API_KEY}`)
      expect(JSON.parse((await call("get_service")).text).mcp_auth).toEqual(
        AUTH,
      )
      expect(
        (
          await call("change_service", {
            mcp_auth: { env: "API_KEY", header: "Authorization" },
          })
        ).text,
      ).toMatch(/Nothing to propose/)
    })

    it("changes nothing when the server refuses it", async () => {
      const { call, id, registeredId } = await launched(mcp())
      mcpAuthorization = "Bearer another-value"
      const was = await loadService(ctx, id)
      const before = await getServer(ctx, registeredId!)
      const calls = docker.state().calls.length

      await call("change_service", { mcp_auth: { env: "API_KEY" } })
      const done = await agree()

      expect(done.isError).toBe(true)
      expect(JSON.stringify(done.content)).toMatch(/Nothing was changed/)
      expect(JSON.stringify(done)).not.toContain(API_KEY)
      expect(await getServer(ctx, registeredId!)).toEqual(before)
      expect((await loadService(ctx, id)).definition).toEqual(was.definition)
      expect(remakes(calls)).toEqual([])
    })

    it("comes with a new variable and its secret in one request, and goes with them when refused", async () => {
      const { call, id, registeredId } = await launched(mcp())
      await createSecret(ctx, { name: "mcp-token", value: "token-value-5555" })
      const was = await loadService(ctx, id)
      const ask = (reason: string) =>
        call("change_service", {
          reason,
          variables: [
            { name: "API_KEY", required: true },
            { name: "LOG_LEVEL", value: "info" },
            { name: "MCP_TOKEN", required: true },
          ],
          env_secrets: [{ name: "MCP_TOKEN", secret: "mcp-token" }],
          mcp_auth: { env: "MCP_TOKEN" },
        })

      mcpAuthorization = "Bearer another-value"
      await ask("It is needed.")
      const failed = await agree()
      expect(failed.isError).toBe(true)
      expect(JSON.stringify(failed.content)).toMatch(/PCP put back what/)
      expect((await getServer(ctx, registeredId!)).authType).toBe("none")
      const back = await loadService(ctx, id)
      expect(back.definition).toEqual(was.definition)
      expect(back.env).toEqual(was.env)
      expect(container()!.state).toBe("running")

      mcpAuthorization = "Bearer token-value-5555"
      const again = await ask("The server takes it now.")
      expect(again.text).toMatch(/permissions\//)
      const done = await agree()
      expect(done.isError, JSON.stringify(done.content)).not.toBe(true)
      expect(await getServer(ctx, registeredId!)).toMatchObject({
        status: "ok",
        authType: "header",
        authSecretId: (await loadService(ctx, id)).env.MCP_TOKEN,
      })
      expect(container()!.volumes).toEqual(["pcp-docs-data:/data"])
      expect(everythingSent()).not.toContain("token-value-5555")
    })

    it("is taken back with a change that does not come up healthy", async () => {
      const { id, registeredId } = await launched(mcp())
      const ask = (await prepareServiceSettings(ctx, id, {
        server: "docs",
        mcp_auth: { env: "API_KEY" },
        publish_ports: [{ container: 5001, host: NEW_PORT }],
        reason: "It is needed.",
      }))!
      // It comes up unhealthy, after the remake gave the server its header.
      anyPort = false

      await expect(changeService(ctx, id, ask.change, FAST)).rejects.toThrow(
        /running as before/,
      )
      expect(await getServer(ctx, registeredId!)).toMatchObject({
        authType: "none",
        authSecretId: null,
        status: "ok",
      })
    })

    it("waits for a server with no health check to listen", async () => {
      const { id, registeredId } = await launched(
        mcp({ health: { kind: "none" } }),
      )
      const { id: secretId } = await createSecret(ctx, {
        name: "mcp-token",
        value: "token-value-5555",
      })
      // Nothing is served for its first moments.
      mcpAuthorization = "Bearer not-yet"
      const later = setTimeout(
        () => (mcpAuthorization = "Bearer token-value-5555"),
        600,
      )

      try {
        expect(
          await setServiceMcpAuth(
            ctx,
            id,
            { env: "MCP_TOKEN", secretId },
            FAST,
          ),
        ).toMatch(/Saved.*made again/)
      } finally {
        clearTimeout(later)
      }
      expect((await getServer(ctx, registeredId!)).status).toBe("ok")
    })

    it("is set by the owner on the service's page, and not once the server is sent something else", async () => {
      const { id, registeredId } = await launched(mcp())
      const own = { env: "API_KEY", header: "X-Token", template: "{{secret}}" }
      const ask = (await prepareServiceSettings(ctx, id, {
        server: "docs",
        mcp_auth: { env: "API_KEY" },
        reason: "It is needed.",
      }))!

      expect(await setServiceMcpAuth(ctx, id, own, FAST)).toBe(
        "Saved: PCP read its tools with it.",
      )
      expect(await getServer(ctx, registeredId!)).toMatchObject({
        authHeaderName: "X-Token",
        authValueTemplate: "{{secret}}",
      })
      expect(await setServiceMcpAuth(ctx, id, own, FAST)).toBe(
        "Nothing changed.",
      )
      await expect(changeService(ctx, id, ask.change, FAST)).rejects.toThrow(
        /changed since this was asked/,
      )
    })

    it("is refused where it cannot be", async () => {
      const { call, id, registeredId } = await launched(
        mcp({
          env: [
            { name: "API_KEY", required: true },
            { name: "REGION", plain: true },
            { name: "SPARE" },
          ],
        }),
      )
      const refused = async (mcp_auth: Record<string, string>, why: RegExp) => {
        const told = await call("change_service", { mcp_auth })
        expect(told.isError, told.text).toBe(true)
        expect(told.text).toMatch(why)
      }

      await refused({ env: "NOPE" }, /not one of the service's variables/)
      await refused({ env: "SPARE" }, /Choose the secret for SPARE/)
      await refused({ env: "REGION" }, /REGION/)
      await refused({ env: "API_KEY", template: "Bearer" }, /\{\{secret\}\}/)
      await refused({ env: "API_KEY", header: "no good" }, /header/)

      await runServiceAction(ctx, id, "stop", FAST)
      await refused({ env: "API_KEY" }, /start it first/)
      await runServiceAction(ctx, id, "start", FAST)

      await db().mcpServer.update({
        where: { id: registeredId! },
        data: { authType: "oauth" },
      })
      await refused({ env: "API_KEY" }, /signs in another way/)
      expect(await db().permissionRequest.count()).toBe(0)
    })

    it("is refused for an API endpoint", async () => {
      const { call } = await launched()
      const told = await call("change_service", {
        mcp_auth: { env: "API_KEY" },
      })
      expect(told.isError).toBe(true)
      expect(told.text).toMatch(/API endpoint, which keeps the header/)
    })
  })

  it("asks nothing where nothing changes, and refuses what it cannot change", async () => {
    const { call, id } = await launched()
    const refused = async (args: Record<string, unknown>, why: RegExp) => {
      const told = await call("change_service", args)
      expect(told.isError, told.text).toBe(true)
      expect(told.text).toMatch(why)
    }

    expect(
      (
        await call("change_service", {
          publish_ports: [{ container: 5001, host: httpPort }],
        })
      ).text,
    ).toMatch(/Nothing to propose/)
    await refused({ server: "nothing" }, /No service called/)
    await refused(
      { env_secrets: [{ name: "API_KEY", secret: "not-there" }] },
      /request_secret/,
    )
    await refused(
      { env_secrets: [{ name: "API_KEY", secret: null }] },
      /API_KEY/,
    )
    await refused(
      { env_secrets: [{ name: "NOPE", secret: "docs-key" }] },
      /no variable called NOPE/,
    )
    await refused({ publish_ports: [{ container: 1 }] }, /does not have/)
    // Its health check and what it registers need the port.
    await refused({ container_ports: [5002] }, /5001/)
    // The API endpoint keeps the secret it was added with.
    await createSecret(ctx, { name: "other-key", value: "other-value-1" })
    await refused(
      { env_secrets: [{ name: "API_KEY", secret: "other-key" }] },
      /rotate_secret/,
    )

    // Another service of the definition could not follow these.
    await launchService(
      ctx,
      await launchInput((await loadService(ctx, id)).host!.id, {
        name: "Docs two",
        definition: undefined,
        definitionId: (await getServer(ctx, id)).definitionId,
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 5001, host: 18_099 }],
        },
      }),
      FAST,
    )
    await refused({ container_ports: [5001, 5002] }, /shares its definition/)
    await refused(
      {
        variables: [
          { name: "API_KEY", required: true },
          { name: "MORE", required: true },
        ],
        env_secrets: [{ name: "MORE", secret: "other-key" }],
      },
      /no value for MORE/,
    )
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("a service's own access to PCP", { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await setup()
    anyPort = true
  })
  afterEach(teardown)

  const PCP_ENV = [
    { name: "API_KEY", required: true },
    { name: "AGENT_PCP_URL", pcp: "address" },
    { name: "AGENT_PCP_TOKEN", pcp: "token" },
  ] satisfies ServiceDefinitionInput["env"]
  const URL = "https://pcp.example.com/mcp"
  const CHOICE = { url: URL, allowAllServers: true, readAllowed: true }

  const launchOne = async (change: Partial<ServiceLaunchInput> = {}) =>
    launchService(
      ctx,
      await launchInput(await pinnedHost(), {
        definition: definition({ env: PCP_ENV }),
        ...change,
      }),
      FAST,
    )

  /** The container's variables, as the engine read them. */
  const given = () =>
    Object.fromEntries(
      docker
        .state()
        .containers["pcp-docs"]!.env.trim()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    )
  const live = async () =>
    (await listApiTokens(ctx)).filter((token) => token.revokedAt === null)
  const generated = () => db().secret.count({ where: { kind: "generated" } })

  it("launches with a token of its own, whose reading tools are allowed", async () => {
    mcpTools = [{ name: "convert", description: "Converts a document" }]
    const other = await launchService(
      ctx,
      await launchInput(await pinnedHost(), { name: "Things" }),
      FAST,
    )
    const { hostId } = await db().serviceSpec.findFirstOrThrow()
    const launched = await launchService(
      ctx,
      await launchInput(hostId!, {
        definition: definition({ env: PCP_ENV }),
        publish: { address: "127.0.0.1", ports: [{ container: 5001 }] },
        pcpAccess: CHOICE,
      }),
      FAST,
    )

    expect(launched.message).toMatch(/can use PCP/)
    const [token] = await live()
    expect(token).toMatchObject({
      name: "Docs sessions",
      allowAllServers: true,
      manageEndpoints: false,
      runCode: false,
    })
    expect(given().AGENT_PCP_URL).toBe(URL)
    expect((await resolveApiToken(given().AGENT_PCP_TOKEN!))!.tokenId).toBe(
      token!.id,
    )
    // Never on a command line, in what is said, or in the service's view.
    const view = await serviceView(ctx, launched.id)
    for (const said of [
      launched.message,
      JSON.stringify(view),
      everythingSent(),
    ]) {
      expect(said).not.toContain(given().AGENT_PCP_TOKEN)
    }
    expect(view.pcp).toEqual({
      variables: { address: "AGENT_PCP_URL", token: "AGENT_PCP_TOKEN" },
      token: { id: token!.id, name: "Docs sessions", live: true },
      url: URL,
    })
    // Every level it got is "allowed", on tools that only read.
    const levels = await db().apiTokenToolAccess.findMany({
      where: { tokenId: token!.id },
    })
    expect(levels.length).toBeGreaterThan(0)
    expect(new Set(levels.map((level) => level.access))).toEqual(
      new Set(["allowed"]),
    )
    expect(
      levels.filter((level) => level.serverId === other.registeredId),
    ).toHaveLength(1)

    // Made again it keeps the same token; its settings saved as well.
    const before = given()
    await recreateService(ctx, launched.id, FAST)
    expect(given()).toEqual(before)
    expect(
      await saveServiceSettings(ctx, launched.id, {
        name: "Docs",
        env: { API_KEY: view.env[0]!.secretId! },
      }),
    ).toEqual({ envChanged: false })

    // Removed, its token ends and nothing PCP made for it stays.
    await removeService(ctx, launched.id, {}, FAST)
    expect(await resolveApiToken(before.AGENT_PCP_TOKEN!)).toBeNull()
    expect(await generated()).toBe(0)
  })

  it("starts with everything at ask when reading is not allowed, and keeps a level for all tokens", async () => {
    await launchOne({ pcpAccess: { ...CHOICE, readAllowed: false } })

    expect(await db().apiTokenToolAccess.count()).toBe(0)
  })

  it("sets neither variable without access, and refuses a secret for them", async () => {
    const launched = await launchOne()

    expect(Object.keys(given())).toEqual(["API_KEY"])
    expect(await live()).toEqual([])
    const { env } = await loadService(ctx, launched.id)
    await expect(
      saveServiceSettings(ctx, launched.id, {
        name: "Docs",
        env: { ...env, AGENT_PCP_TOKEN: env.API_KEY! },
      }),
    ).rejects.toThrow(/PCP fills it in/)
    await expect(
      launchService(
        ctx,
        await launchInput((await loadService(ctx, launched.id)).host!.id, {
          name: "Other",
          pcpAccess: CHOICE,
        }),
        FAST,
      ),
    ).rejects.toThrow(/does not say which variables/)
  })

  it("leaves no token when the launch fails, but keeps it with a service PCP keeps", async () => {
    answers["/health"] = { status: 500, body: "" }
    const failure = await launchOne({ pcpAccess: CHOICE }).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(KeptFailedLaunch)
    const { serviceId } = failure as KeptFailedLaunch
    expect(await live()).toHaveLength(1)

    answers["/health"] = { status: 200, body: "{}" }
    const { env } = await loadService(ctx, serviceId)
    await relaunchService(ctx, serviceId, { env }, { ...FAST, launch: true })
    expect((await resolveApiToken(given().AGENT_PCP_TOKEN!))!.tokenId).toBe(
      (await live())[0]!.id,
    )

    await removeService(ctx, serviceId, {}, FAST)
    expect(await live()).toEqual([])

    // Refused before anything was made: nothing is kept.
    docker.update((state) => {
      state.failPull = [definition().image!]
    })
    const { id: host } = (await db().mcpServer.findFirst({
      where: { kind: "ssh" },
    }))!
    await launchService(
      ctx,
      await launchInput(host, {
        definition: definition({ env: PCP_ENV }),
        pcpAccess: CHOICE,
      }),
      FAST,
    ).catch((error: unknown) => error)
    for (const { id } of await db()
      .serviceSpec.findMany({
        select: { serverId: true },
      })
      .then((rows) => rows.map((row) => ({ id: row.serverId })))) {
      await removeService(ctx, id, {}, FAST)
    }
    expect(await live()).toEqual([])
    expect(await generated()).toBe(0)
  })

  it("is given to a service that runs, under the variables named, renewed and taken away", async () => {
    const launched = await launchOne({ definition: definition() })
    const variables = { address: "PCP_MCP_URL", token: "PCP_MCP_TOKEN" }

    await expect(
      giveServiceAccess(ctx, launched.id, { choice: CHOICE }, FAST),
    ).rejects.toThrow(/name them/)
    await giveServiceAccess(
      ctx,
      launched.id,
      { choice: { ...CHOICE, name: "My agent" }, variables },
      FAST,
    )
    const first = given()
    expect(first.PCP_MCP_URL).toBe(URL)
    expect(first.API_KEY).toBe(API_KEY)
    expect((await live()).map((token) => token.name)).toEqual(["My agent"])

    // A new token ends the one before, once it runs.
    await giveServiceAccess(ctx, launched.id, { choice: CHOICE }, FAST)
    expect(given().PCP_MCP_TOKEN).not.toBe(first.PCP_MCP_TOKEN)
    expect(await resolveApiToken(first.PCP_MCP_TOKEN!)).toBeNull()
    expect(await live()).toHaveLength(1)
    expect(await generated()).toBe(1)

    const second = given()
    expect(await takeServiceAccess(ctx, launched.id, FAST)).toMatch(/revoked/)
    expect(await resolveApiToken(second.PCP_MCP_TOKEN!)).toBeNull()
    expect(given()).toEqual({ API_KEY, LOG_LEVEL: "info" })
    expect(await generated()).toBe(0)
    await expect(takeServiceAccess(ctx, launched.id, FAST)).rejects.toThrow(
      /no access to PCP/,
    )
  })

  it("puts back what it had when it does not come up with the new token", async () => {
    const launched = await launchOne({ pcpAccess: CHOICE })
    const before = given()
    let starts = 0
    const health = answers["/health"]!
    Object.defineProperty(answers, "/health", {
      configurable: true,
      get: () =>
        given().AGENT_PCP_TOKEN === before.AGENT_PCP_TOKEN
          ? health
          : (starts++, { status: 500, body: "" }),
    })

    await expect(
      giveServiceAccess(ctx, launched.id, { choice: CHOICE }, FAST),
    ).rejects.toThrow(/runs as before|put back/i)

    expect(starts).toBeGreaterThan(0)
    expect(given()).toEqual(before)
    expect(await resolveApiToken(before.AGENT_PCP_TOKEN!)).not.toBeNull()
    expect(await live()).toHaveLength(1)
    expect(await generated()).toBe(1)
  })

  it("is proposed by an assistant, but only the owner says what its token reaches", async () => {
    const launched = await launchOne({ definition: definition() })
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      manageEndpoints: true,
    })
    const scope: GatewayScope = {
      ...(await resolveApiToken(token))!,
      ...PUBLIC,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    const { slug } = await getServer(ctx, launched.id)
    const call = async (name: string, args: Record<string, unknown>) =>
      (
        (await client.callTool(entryCall(name, { server: slug, ...args })))
          .content as Array<{ text: string }>
      )[0]!.text
    const propose = (args: Record<string, unknown>) =>
      call("change_service", { reason: "Its sessions need it.", ...args })
    const waiting = async () =>
      (
        await db().permissionRequest.findFirstOrThrow({
          where: { kind: "service_change", status: "pending" },
        })
      ).id

    expect(
      await propose({ pcp_access: true, container_ports: [5001] }),
    ).toMatch(/on its own/)
    expect(await propose({ pcp_access: false })).not.toMatch(/permissions\//)
    expect(await propose({ pcp_access: true })).toMatch(/permissions\//)

    const request = await waiting()
    const view = (await getPermissionView(ctx, request, PUBLIC))!
    expect(view.title).toBe("Give Docs service access to PCP?")
    expect(view.pcpAccess).toEqual({
      tokenName: "Docs sessions",
      variables: { address: "PCP_MCP_URL", token: "PCP_MCP_TOKEN" },
      required: true,
    })
    // A yes with no choice of the owner's gives nothing.
    expect(
      (await decidePermission(ctx, request, "allow_once", PUBLIC)).isError,
    ).toBe(true)
    expect(await live()).toHaveLength(1)

    const done = await decidePermission(ctx, request, "allow_once", {
      ...PUBLIC,
      pcpAccess: {
        ...CHOICE,
        allowAllServers: false,
        serverIds: [launched.registeredId!],
      },
    })
    expect(done.isError).not.toBe(true)
    const made = (await live()).find((entry) => entry.name !== "Claude")!
    expect(made.allowAllServers).toBe(false)
    const read = await call("get_service", {})
    expect(JSON.parse(read).pcp_access).toBe(true)
    for (const said of [read, JSON.stringify(done)]) {
      expect(said).not.toContain(given().PCP_MCP_TOKEN)
    }

    // The variables stay as they are while it has access…
    expect(
      await propose({ variables: [{ name: "API_KEY", required: true }] }),
    ).toMatch(/pcp_access false/)
    expect(
      await propose({ env_secrets: [{ name: "PCP_MCP_TOKEN", secret: null }] }),
    ).toMatch(/pcp_access/)

    // …which is taken away the same way.
    await propose({ pcp_access: false, reason: "It is done with it." })
    await decidePermission(ctx, await waiting(), "allow_once", PUBLIC)
    expect((await live()).map((entry) => entry.name)).toEqual(["Claude"])
    expect(given().PCP_MCP_TOKEN).toBeUndefined()
  })

  it("says when its token no longer works", async () => {
    const launched = await launchOne({ pcpAccess: CHOICE })
    await revokeApiToken(ctx, (await live())[0]!.id)

    expect((await serviceView(ctx, launched.id)).pcp.token?.live).toBe(false)
  })
})

describe("a service's public address", { timeout: 30_000 }, () => {
  const PCP = "https://pcp.example"
  let hostId: string
  let id: string
  /** Every request the service got. */
  let got: Array<{ method: string; url: string; headers: object; body: string }>

  /** The service answers as `answer` says, from now on. */
  function serve(
    answer: (request: IncomingMessage, r: ServerResponse) => void,
  ) {
    http.removeAllListeners("request")
    http.on("request", (request: IncomingMessage, response: ServerResponse) => {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        got.push({
          method: request.method!,
          url: request.url!,
          headers: request.headers,
          body,
        })
        answer(request, response)
      })
    })
  }

  beforeEach(async () => {
    await setup()
    hostId = await pinnedHost()
    ;({ id } = await launchService(
      ctx,
      await launchInput(hostId, {
        definition: definition({ registers: MCP_WITH_AUTH }),
      }),
      FAST,
    ))
    got = []
    serve((_request, response) => response.end("hello"))
  })
  afterEach(teardown)

  async function publish(): Promise<string> {
    await publishService(ctx, id, PUBLIC)
    return (await serviceView(ctx, id)).publication!.path.split("/")[2]!
  }

  const ask = (secret: string, path = "/mcp", init?: RequestInit) =>
    forwardToPublished(new Request(`${PCP}/services/x`, init), {
      secret,
      path,
      publicUrl: PCP,
    })

  it("is off until it is turned on, and then takes a request there and back as it is", async () => {
    expect((await serviceView(ctx, id)).publication).toBeNull()
    expect((await ask("A".repeat(43))).status).toBe(404)
    expect((await ask("../../servers")).status).toBe(404)

    const secret = await publish()
    const base = `${PCP}/services/${secret}`
    serve((_request, response) =>
      response
        .writeHead(401, {
          "mcp-session-id": "s1",
          "set-cookie": "pcp_session=theirs",
          "clear-site-data": '"cookies"',
          "content-security-policy": "default-src 'none'",
          "www-authenticate": `Bearer realm="docs", resource_metadata="http://127.0.0.1:${httpPort}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end("sign in"),
    )
    const answer = await ask(secret, "/mcp?a=%2Fb", {
      method: "POST",
      body: '{"jsonrpc":"2.0"}',
      headers: {
        authorization: "Bearer the-client's-own",
        "mcp-protocol-version": "2025-11-25",
        cookie: "pcp_session=the-owner's",
        "x-forwarded-for": "10.0.0.1",
        "x-pcp-peer": "127.0.0.1",
      },
    })

    expect(answer.status).toBe(401)
    expect(await answer.text()).toBe("sign in")
    expect(answer.headers.get("mcp-session-id")).toBe("s1")
    expect(answer.headers.get("set-cookie")).toBeNull()
    expect(answer.headers.get("clear-site-data")).toBeNull()
    // Its pages are never PCP's own, though they come from PCP's host.
    const policy = answer.headers.get("content-security-policy")!
    expect(policy).toMatch(/^default-src 'none', sandbox /)
    expect(policy).not.toContain("allow-same-origin")
    expect(answer.headers.get("www-authenticate")).toBe(
      `Bearer realm="docs", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    )

    expect(got).toHaveLength(1)
    const [{ headers, ...sent }] = got as [(typeof got)[number]]
    expect(sent).toEqual({
      method: "POST",
      url: "/mcp?a=%2Fb",
      body: '{"jsonrpc":"2.0"}',
    })
    expect(headers).toMatchObject({
      host: `127.0.0.1:${httpPort}`,
      // The client's, never the secret PCP sends with its own calls.
      authorization: "Bearer the-client's-own",
      "mcp-protocol-version": "2025-11-25",
      "x-forwarded-host": "pcp.example",
      "x-forwarded-proto": "https",
      "x-forwarded-prefix": `/services/${secret}`,
    })
    for (const name of ["cookie", "x-forwarded-for", "x-pcp-peer"]) {
      expect(headers).not.toHaveProperty(name)
    }
  })

  it("leads a redirect of the service's back to its own address", async () => {
    const secret = await publish()
    const base = `/services/${secret}`

    for (const [location, expected] of [
      ["/login?next=1", `${base}/login?next=1`],
      [`${base}/login`, `${base}/login`],
      [`http://127.0.0.1:${httpPort}/mcp/`, `${PCP}${base}/mcp/`],
      [`${PCP}/mcp/`, `${PCP}${base}/mcp/`],
      ["https://login.example/authorize", "https://login.example/authorize"],
      ["next", "next"],
    ]) {
      serve((_request, response) => response.writeHead(307, { location }).end())
      const answer = await ask(secret)
      expect(answer.status).toBe(307)
      expect(answer.headers.get("location")).toBe(expected)
    }
  })

  it("streams, and ends what is open when it is turned off, for good", async () => {
    const secret = await publish()
    let open: ServerResponse
    let closed = false
    serve((_request, response) => {
      open = response
      response.on("close", () => (closed = true))
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write("data: 1\n\n")
    })
    const reader = (await ask(secret)).body!.getReader()
    const next = async () =>
      new TextDecoder().decode((await reader.read()).value)

    expect(await next()).toBe("data: 1\n\n")
    open!.write("data: 2\n\n")
    expect(await next()).toBe("data: 2\n\n")

    expect(await unpublishService(ctx, id)).toMatch(/no longer public/)
    await expect(reader.read()).rejects.toThrow()
    await vi.waitFor(() => expect(closed).toBe(true))
    expect((await ask(secret)).status).toBe(404)

    // On again, it is another address.
    const again = await publish()
    expect(again).not.toBe(secret)
    expect((await ask(secret)).status).toBe(404)
  })

  it("lets a client that went away go, and takes only so many at once", async () => {
    const secret = await publish()
    let waiting = 0
    serve((_request, response) => {
      waiting++
      response.on("close", () => waiting--)
      response.writeHead(200).write("x")
    })
    const client = new AbortController()
    const answers = await Promise.all(
      Array.from({ length: 32 }, () =>
        ask(secret, "/", { signal: client.signal }),
      ),
    )
    expect(answers.every(({ status }) => status === 200)).toBe(true)
    const refused = await ask(secret)
    expect(refused.status).toBe(503)
    expect(refused.headers.get("retry-after")).toBeTruthy()

    client.abort()
    await vi.waitFor(() => expect(waiting).toBe(0))
    serve((_request, response) => response.end("hello"))
    expect((await ask(secret)).status).toBe(200)
  })

  it("keeps nothing that opens without the address, and never leaves with an export", async () => {
    const secret = await publish()
    const row = await db().servicePublication.findFirstOrThrow()
    const key = await readSecretValue(
      ctx,
      (await getServer(ctx, hostId)).authSecretId!,
    )
    const stored = Buffer.concat([
      Buffer.from(JSON.stringify({ ...row, secret: "", target: "" })),
      Buffer.from(row.secret),
      Buffer.from(row.target!),
    ]).toString("latin1")

    for (const plain of [secret, key.slice(60, 100), "127.0.0.1"]) {
      expect(stored).not.toContain(plain)
    }

    const file = await exportVault(ctx, "export password 123")
    const { payload } = await readExport(file, "export password 123")
    expect(JSON.stringify(payload)).not.toContain(row.secretHash)
  })

  it("answers nothing while the service is stopped, off or elsewhere, and only at its own port", async () => {
    const secret = await publish()
    expect(await (await ask(secret)).text()).toBe("hello")

    await runServiceAction(ctx, id, "stop", FAST)
    expect((await ask(secret)).status).toBe(503)
    expect((await serviceView(ctx, id)).publication!.answers).toBe(false)
    http.removeAllListeners("request")
    http.on("request", (_request, response: ServerResponse) =>
      response.end("hello"),
    )
    await runServiceAction(ctx, id, "start", FAST)
    expect((await ask(secret)).status).toBe(200)

    await writeServer(ctx, id, { enabled: false })
    expect((await ask(secret)).status).toBe(503)
    await writeServer(ctx, id, { enabled: true })

    // Its port moves: the old one may be another's now, so nothing goes
    // there, and the next request with the vault's key says where it is.
    anyPort = true
    const loaded = await loadService(ctx, id)
    await changeService(
      ctx,
      id,
      {
        basis: (await prepareServiceSettings(ctx, id, {
          server: "docs",
          publish_ports: [{ container: 5001, host: 41_234 }],
          reason: "Its port is needed.",
        }))!.change.basis,
        definition: null,
        env: loaded.env,
        values: loaded.values,
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 5001, host: 41_234 }],
        },
      },
      FAST,
    )
    const opened = ssh.connections()
    expect((await ask(secret)).status).toBe(503)
    expect(ssh.connections()).toBe(opened)
    await reconcileServices(ctx, PUBLIC)
    expect((await ask(secret)).status).toBe(200)

    // The owner no longer trusts the SSH server's host key.
    await forgetSshHostKey(ctx, hostId)
    await reconcileServices(ctx, PUBLIC)
    expect((await ask(secret)).status).toBe(503)
    await syncServerTools(ctx, await getServer(ctx, hostId), {
      ...PUBLIC,
      byOwner: true,
    })
    await reconcileServices(ctx, PUBLIC)
    expect((await ask(secret)).status).toBe(200)

    // What is wrong with the tunnel is said to nobody outside.
    forwarding = false
    closeAllSshConnections()
    const cut = await ask(secret)
    expect(cut.status).toBe(502)
    expect(await cut.text()).toBe("This service could not be reached.")

    await removeService(ctx, id, {}, FAST)
    expect((await ask(secret)).status).toBe(404)
  })

  it("is never an exit's, which would be an open proxy", async () => {
    await writeServiceDefinition(ctx, id, {
      ...(await loadService(ctx, id)).definition,
      registers: { kind: "exit", port: 5001, protocol: "http" },
    })
    await expect(publishService(ctx, id, PUBLIC)).rejects.toThrow(/exit/)
    expect(await db().servicePublication.count()).toBe(0)
  })

  it("leads to the port of what the service serves", () => {
    const ports = [{ container: 1 }, { container: 2 }, { container: 3 }]
    const of = (change: Partial<ServiceDefinitionInput>) =>
      publicPort(parseServiceDefinition(definition({ ports, ...change })))
    const health = { kind: "http", port: 2, path: "/" } as const

    expect(of({ health, registers: { ...MCP, port: 3 } })).toBe(3)
    expect(of({ health, registers: { kind: "none" } })).toBe(2)
    expect(of({ health: { kind: "none" }, registers: { kind: "none" } })).toBe(
      1,
    )
  })

  it("is turned on and off by an assistant's proposal, on the owner's yes alone", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      manageEndpoints: true,
    })
    const scope: GatewayScope = {
      ...(await resolveApiToken(token))!,
      ...PUBLIC,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    const { slug } = await getServer(ctx, id)
    const call = async (name: string, args: Record<string, unknown>) =>
      (
        (await client.callTool(entryCall(name, { server: slug, ...args })))
          .content as Array<{ text: string }>
      )[0]!.text
    const propose = (args: Record<string, unknown>) =>
      call("change_service", { reason: "A colleague uses it.", ...args })
    const waiting = async () =>
      (
        await db().permissionRequest.findFirstOrThrow({
          where: { kind: "service_change", status: "pending" },
        })
      ).id

    expect(
      await propose({ public_address: true, container_ports: [5001] }),
    ).toMatch(/on its own/)
    expect(await propose({ public_address: false })).not.toMatch(
      /permissions\//,
    )
    expect(await propose({ public_address: true })).toMatch(/permissions\//)
    expect(await db().servicePublication.count()).toBe(0)

    const view = (await getPermissionView(ctx, await waiting(), PUBLIC))!
    expect(view.title).toBe("Make Docs service reachable from outside?")
    expect(view.lines.join("\n")).toContain("port 5001")
    const done = await decidePermission(
      ctx,
      await waiting(),
      "allow_once",
      PUBLIC,
    )
    const { path } = (await serviceView(ctx, id)).publication!
    expect(JSON.stringify(done)).toContain(`${PUBLIC.publicUrl}${path}`)
    expect(path).toMatch(/\/mcp$/)

    // Another token reads that it is public, never the way past its levels.
    const read = await call("get_service", {})
    expect(JSON.parse(read).public_address).toBe(true)
    expect(read).not.toContain(path)

    expect(
      await propose({ public_address: false, reason: "It is done with it." }),
    ).toMatch(/permissions\//)
    await decidePermission(ctx, await waiting(), "allow_once", PUBLIC)
    expect(await db().servicePublication.count()).toBe(0)
  })
})

describe("updates PCP makes by itself", { timeout: 60_000 }, () => {
  const OLD = `ghcr.io/example/docs@${DIGEST}`
  const NEWER = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`
  const TRUST = {
    image: "ghcr.io/example/docs:latest",
    repository: "example/docs",
    workflow: ".github/workflows/release.yml",
    ref: "refs/heads/main",
  }
  const signed = (run: number, change: Partial<FakeProvenance> = {}) => ({
    identity:
      "https://github.com/example/docs/.github/workflows/release.yml@refs/heads/main",
    repository: "example/docs",
    ref: "refs/heads/main",
    run,
    ...change,
  })
  let id: string

  beforeEach(async () => {
    await setup()
    id = (await launchService(ctx, await launchInput(await pinnedHost()), FAST))
      .id
    docker.update((state) => {
      state.provenance = { [OLD]: signed(10), [NEWER]: signed(11) }
    })
  })
  afterEach(teardown)

  const container = () => docker.state().containers["pcp-docs"]
  const look = () => autoUpdateService(ctx, id, FAST)
  const view = async () => (await serviceView(ctx, id)).updates
  const pinned = async () => (await loadService(ctx, id)).definition.image
  const bell = async () => (await updateNotices(ctx)).map((each) => each.title)

  it("does nothing until the owner chose it, for that service", async () => {
    await expect(look()).resolves.toEqual({ did: "nothing" })
    await autoUpdateServices(ctx, FAST)
    expect(container()!.image).toBe(OLD)
  })

  it("deploys a signed image by its digest after a request, once in a while, and keeps the history", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    const now = Date.now()
    await autoUpdateServices(ctx, FAST, { now })

    expect(container()!.image).toBe(NEWER)
    expect(await pinned()).toBe(NEWER)
    expect(await view()).toMatchObject({
      choice: { ...TRUST, paused: false },
      held: null,
      problem: null,
      history: [{ from: OLD, to: NEWER, by: "automatic", outcome: "updated" }],
    })
    expect(await bell()).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)

    // Not again before its time, and nothing once it runs the newest.
    const calls = docker.state().calls.length
    await autoUpdateServices(ctx, FAST, { now: now + 60_000 })
    expect(docker.state().calls.length).toBe(calls)
    await autoUpdateServices(ctx, FAST, { now: now + 15 * 60_000 })
    expect(docker.state().calls.length).toBeGreaterThan(calls)
    expect((await view()).history).toHaveLength(1)
  })

  it.each([
    ["no provenance", undefined],
    [
      "another workflow's",
      signed(11, {
        identity:
          "https://github.com/example/docs/.github/workflows/pr.yml@refs/heads/main",
      }),
    ],
    [
      "another branch's",
      signed(11, {
        identity:
          "https://github.com/example/docs/.github/workflows/release.yml@refs/heads/dev",
        ref: "refs/heads/dev",
      }),
    ],
    ["another repository's", signed(11, { repository: "mallory/docs" })],
  ])("holds an image with %s, and looks again", async (_, provenance) => {
    await setAutoUpdates(ctx, id, TRUST)
    docker.update((state) => {
      delete state.provenance[NEWER]
      if (provenance) state.provenance[NEWER] = provenance
    })

    expect(await look()).toMatchObject({ did: "held" })
    expect(container()!.image).toBe(OLD)
    expect(await pinned()).toBe(OLD)
    expect((await view()).held).toMatchObject({
      image: NEWER,
      kind: "unverified",
    })
    // A workflow signs a moment after it pushed: told the second time.
    expect(await bell()).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 5))
    await look()
    expect(await bell()).toEqual([
      "Docs service has a new image PCP did not deploy",
    ])

    docker.update((state) => {
      state.provenance[NEWER] = signed(11)
    })
    expect(await look()).toEqual({ did: "updated" })
    expect((await view()).held).toBeNull()
    expect(await bell()).toEqual([])
  })

  it("finds the digest that is signed where the engine names an image by two", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    docker.update((state) => {
      state.otherDigests = [`sha256:${"e".repeat(64)}`]
    })

    expect(await look()).toEqual({ did: "updated" })
    expect(container()!.image).toBe(NEWER)
  })

  describe("where the platform's manifest comes first, signed without a provenance", () => {
    const PLATFORM = `ghcr.io/example/docs@sha256:${"e".repeat(64)}`

    beforeEach(async () => {
      await setAutoUpdates(ctx, id, TRUST)
      docker.update((state) => {
        state.otherDigests = [PLATFORM.split("@")[1]!]
        state.provenance[PLATFORM] = signed(11, {
          predicateType: "https://sigstore.dev/cosign/sign/v1",
        })
      })
    })

    const forAssistant = async () =>
      (await serviceForAssistant(ctx, id, { secretNames: false }))
        .automatic_updates

    it("deploys the index that has one", async () => {
      expect(await look()).toEqual({ did: "updated" })
      expect(container()!.image).toBe(NEWER)
      expect(await forAssistant()).toMatchObject({ held: null, problem: null })
    })

    it.each([
      ["has none either", undefined],
      [
        "has one whose signature is not valid",
        "no matching attestations: failed to verify signature: invalid signature when validating ASN.1 encoded signature",
      ],
    ])("holds it when the index %s", async (_, error) => {
      docker.update((state) => {
        delete state.provenance[NEWER]
        state.cosignErrors = error ? { [NEWER]: error } : {}
      })

      expect(await look()).toMatchObject({
        did: "held",
        held: {
          kind: "unverified",
          detail: expect.stringMatching(/found: https:\/\/sigstore\.dev/),
        },
      })
      expect(container()!.image).toBe(OLD)
      expect(await forAssistant()).toMatchObject({
        held: { reason: expect.stringMatching(/no signed provenance/) },
        problem: null,
      })
    })

    it.each([
      ["the index", NEWER, "Get https://ghcr.io/v2/: dial tcp: i/o timeout"],
      // Not passed over, though the index would pass.
      ["the manifest", PLATFORM, "Get https://ghcr.io/v2/: connection refused"],
      ["the manifest", PLATFORM, "converting to consumable policy: bad JSON"],
    ])(
      "deploys and holds nothing when %s could not be checked, and says so",
      async (_, image, error) => {
        docker.update((state) => {
          state.cosignErrors = { [image]: error }
        })

        expect(await look()).toMatchObject({ did: "failed" })
        expect(container()!.image).toBe(OLD)
        expect(await forAssistant()).toMatchObject({
          held: null,
          problem: {
            at: expect.any(String),
            message: expect.stringContaining(error),
          },
        })

        docker.update((state) => {
          state.cosignErrors = {}
        })
        expect(await look()).toEqual({ did: "updated" })
        expect(await forAssistant()).toMatchObject({ problem: null })
      },
    )
  })

  it("holds an older build the tag was moved back to", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    docker.update((state) => {
      state.provenance[NEWER] = signed(9)
    })

    expect(await look()).toMatchObject({ did: "held", held: { kind: "older" } })
    expect(container()!.image).toBe(OLD)
  })

  it("holds an image that asks for more, until the owner runs it", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    docker.update((state) => {
      state.configs = {
        [OLD]: { User: "node", ExposedPorts: { "5001/tcp": {} } },
        [NEWER]: {
          User: "",
          ExposedPorts: { "5001/tcp": {}, "9000/tcp": {} },
          Volumes: { "/data/cache": {}, "/state": {} },
        },
      }
    })

    expect(await look()).toMatchObject({
      did: "held",
      held: {
        kind: "needs",
        reason:
          "It asks for what the image that runs does not: port 9000/tcp, a volume at /state, to run as root.",
      },
    })
    expect(container()!.image).toBe(OLD)
    expect(await bell()).toHaveLength(1)
    await expect(runHeldImage(ctx, id, OLD, FAST)).rejects.toThrow(/another/)

    await runHeldImage(ctx, id, NEWER, FAST)
    expect(container()!.image).toBe(NEWER)
    expect(await view()).toMatchObject({
      held: null,
      history: [{ by: "owner", outcome: "updated" }],
    })
    expect(await bell()).toEqual([])
  })

  it("puts the image from before back when the new one does not come up, and leaves it there", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    docker.update((state) => {
      state.brokenImages = [NEWER]
      // The registry no longer has the old one: the SSH server does.
      state.failPull = [OLD]
      state.images = [OLD]
    })

    expect(await look()).toMatchObject({
      did: "held",
      held: { kind: "failed" },
    })
    expect(container()).toMatchObject({ image: OLD, state: "running" })
    expect(await pinned()).toBe(OLD)
    expect(await view()).toMatchObject({
      held: { image: NEWER, detail: expect.stringMatching(/exited/) },
      history: [{ to: NEWER, outcome: "restored" }],
    })
    expect(await bell()).toEqual(["Docs service could not be updated"])

    // Not tried again, until there is another.
    expect(await look()).toEqual({ did: "nothing" })
    expect((await view()).history).toHaveLength(1)
    const next = `ghcr.io/example/docs@sha256:${"d".repeat(64)}`
    docker.update((state) => {
      state.digest = `sha256:${"d".repeat(64)}`
      state.provenance[next] = signed(12)
    })
    expect(await look()).toEqual({ did: "updated" })
    expect(container()!.image).toBe(next)
  })

  describe("the owner's own or agreed update to one that does not come up", () => {
    const ways: Array<[string, "owner" | "request", () => Promise<unknown>]> = [
      ["their update", "owner", () => updateService(ctx, id, FAST)],
      ["an image held", "owner", () => runHeldImage(ctx, id, NEWER, FAST)],
      [
        "an agreed request",
        "request",
        async () => {
          const loaded = await loadService(ctx, id)
          const { token } = await createApiToken(ctx, {
            name: "Claude",
            allowAllServers: true,
          })
          await runCall(
            ctx,
            await getServer(ctx, id),
            "update",
            {},
            { ...PUBLIC, tokenId: (await resolveApiToken(token))!.tokenId },
          )
          const row = await db().permissionRequest.findFirstOrThrow({
            where: { kind: "service_change", serverId: loaded.server.id },
          })
          const done = await decidePermission(
            ctx,
            row.id,
            "allow_once",
            PUBLIC,
            {
              ...defaultExecutor,
              updateService: (own, service, _, change) =>
                updateService(own, service, FAST, change),
            },
          )
          expect(done.isError).toBe(true)
          throw new Error(JSON.stringify(done.content))
        },
      ],
    ]

    it.each(ways)("puts back what ran: %s", async (_, by, update) => {
      await setAutoUpdates(ctx, id, TRUST)
      // Held first, for the owner to run.
      docker.update((state) => {
        delete state.provenance[NEWER]
      })
      await look()
      docker.update((state) => {
        state.provenance[NEWER] = signed(11)
        state.brokenImages = [NEWER]
        state.failPull = [OLD]
        state.images = [OLD]
      })
      const { spec } = await loadService(ctx, id)

      await expect(update()).rejects.toThrow(
        /PCP put back what Docs service had.*running as before.*exited/s,
      )
      expect(container()).toMatchObject({ image: OLD, state: "running" })
      expect((await loadService(ctx, id)).spec.hash).toBe(spec.hash)
      expect(await view()).toMatchObject({
        held: { image: NEWER, kind: "failed" },
        history: [{ from: OLD, to: NEWER, by, outcome: "restored" }],
      })
      // Automatic updates do not take it down again with the same image.
      expect(await look()).toEqual({ did: "nothing" })
      expect((await view()).history).toHaveLength(1)
    })

    it("goes back to the image that ran where the definition pinned the new one already", async () => {
      const { definition: before } = await loadService(ctx, id)
      await writeServiceDefinition(ctx, id, { ...before, image: NEWER })
      docker.update((state) => {
        state.brokenImages = [NEWER]
      })

      await expect(updateService(ctx, id, FAST)).rejects.toThrow(/put back/)
      expect(container()).toMatchObject({ image: OLD, state: "running" })
      expect(await pinned()).toBe(NEWER)
      expect((await view()).history).toMatchObject([
        { from: OLD, to: NEWER, outcome: "restored" },
      ])
    })

    it("leaves a stopped service stopped, and says when the old one is down too", async () => {
      await runServiceAction(ctx, id, "stop", FAST)
      docker.update((state) => {
        state.brokenImages = [NEWER]
      })
      await expect(updateService(ctx, id, FAST)).rejects.toThrow(
        /stopped as before/,
      )
      expect(container()).toMatchObject({ image: OLD, state: "exited" })

      docker.update((state) => {
        state.brokenImages = [NEWER, OLD]
      })
      await expect(updateService(ctx, id, FAST)).rejects.toThrow(
        /could not make its container again/,
      )
      expect(await pinned()).toBe(OLD)
      expect((await view()).history[0]).toMatchObject({ outcome: "failed" })
    })
  })

  it("stops when paused or turned off, and does not undo the owner's own update", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    await pauseAutoUpdates(ctx, id, true)
    expect(await look()).toEqual({ did: "nothing" })
    await pauseAutoUpdates(ctx, id, false)
    expect(await look()).toEqual({ did: "updated" })

    // The owner goes back to the old one: the new one is not brought back.
    await updateService(ctx, id, FAST, { image: OLD })
    expect(await look()).toEqual({ did: "nothing" })
    expect(container()!.image).toBe(OLD)
    expect((await view()).held).toBeNull()

    await setAutoUpdates(ctx, id, null)
    expect((await view()).choice).toBeNull()
    expect(await look()).toEqual({ did: "nothing" })
  })

  it("changes nothing when the owner pauses while it looks", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    const under = look()
    await vi.waitFor(() =>
      expect(JSON.stringify(docker.state().calls)).toContain(
        "verify-attestation",
      ),
    )
    await pauseAutoUpdates(ctx, id, true)

    await under
    expect(container()!.image).toBe(OLD)
    expect((await view()).choice?.paused).toBe(true)
  })

  it("leaves a stopped service alone, and says when it could not look", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    await runServiceAction(ctx, id, "stop", FAST)
    expect(await look()).toEqual({ did: "nothing" })
    await runServiceAction(ctx, id, "start", FAST)

    docker.update((state) => {
      state.failCosign = "could not reach the transparency log"
    })
    expect(await look()).toMatchObject({ did: "failed" })
    expect((await view()).problem!.message).toMatch(/transparency log/)
    expect(container()!.image).toBe(OLD)
  })

  it("puts back what ran when PCP stopped in the middle of an update", async () => {
    await setAutoUpdates(ctx, id, TRUST)
    const { definition: before } = await loadService(ctx, id)
    await writeServiceDefinition(ctx, id, { ...before, image: NEWER })
    await changeLog(ctx, id, () => ({ pending: { from: OLD, to: NEWER } }))
    docker.update((state) => {
      delete state.containers["pcp-docs"]
    })

    expect(await look()).toEqual({ did: "nothing" })
    expect(container()).toMatchObject({ image: OLD, state: "running" })
    expect(await pinned()).toBe(OLD)
    expect((await view()).history).toMatchObject([{ outcome: "restored" }])
  })

  it("gives each new image the folders the owner gave the service, as they are, and changes none", async () => {
    const root = realpathSync(
      mkdtempSync(path.join(process.cwd(), "node_modules", "pcp-folders-")),
    )
    const folder = path.join(root, "media")
    const mounts = [`type=bind,source=${folder},target=/media,readonly`]
    const given = {
      folders: [{ folder, path: "/media", access: "read" }],
      runAsLogin: false,
    }

    try {
      mkdirSync(folder)
      await setServiceFolders(ctx, id, given, FAST)
      await setAutoUpdates(ctx, id, TRUST)

      // One that is gone stops the update before the container is touched.
      rmSync(folder, { recursive: true })
      expect(await look()).toMatchObject({
        did: "failed",
        message: expect.stringMatching(/PCP makes none/),
      })
      expect(container()).toMatchObject({
        image: OLD,
        state: "running",
        mounts,
      })
      expect(readdirSync(root)).toEqual([])

      // One that does not come up gives the image from before its folders back.
      mkdirSync(folder)
      docker.update((state) => {
        state.brokenImages = [NEWER]
      })
      expect(await look()).toMatchObject({ did: "held" })
      expect(container()).toMatchObject({
        image: OLD,
        state: "running",
        mounts,
      })

      docker.update((state) => {
        state.brokenImages = []
      })
      await setAutoUpdates(ctx, id, null)
      await setAutoUpdates(ctx, id, TRUST)
      expect(await look()).toEqual({ did: "updated" })
      expect(container()).toMatchObject({ image: NEWER, mounts })
      expect((await loadService(ctx, id)).folders).toEqual(given)

      // Asking for them names the folders, and holds only for those shown.
      const asked = (await prepareServiceAuto(ctx, id, {
        server: "docs",
        automatic_updates: { state: "on", ref: "refs/heads/next" },
        reason: "Another branch.",
      }))!
      expect(asked.shown.lines.join("\n")).toContain(
        `${folder} at /media, read only`,
      )
      await setServiceFolders(
        ctx,
        id,
        {
          ...given,
          folders: [{ folder, path: "/media", access: "write" }],
        },
        FAST,
      )
      await expect(applyServiceAuto(ctx, asked)).rejects.toThrow(
        /changed since/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("follows a tag of the image it runs only, and travels in no export", async () => {
    await expect(
      setAutoUpdates(ctx, id, { ...TRUST, image: "ghcr.io/mallory/docs:1" }),
    ).rejects.toThrow(/follow a tag of that image/)

    await setAutoUpdates(ctx, id, TRUST)
    const row = await db().serviceUpdates.findFirstOrThrow()
    expect(Buffer.from(row.choice!).toString("latin1")).not.toContain("example")
    const file = await exportVault(ctx, "export password 123")
    expect(
      JSON.stringify(await readExport(file, "export password 123")),
    ).not.toContain("release.yml")
  })

  describe("looked at at once by an assistant's update", () => {
    let tokenId: string
    let scope: GatewayScope

    beforeEach(async () => {
      const { token } = await createApiToken(ctx, {
        name: "Claude",
        allowAllServers: true,
      })
      scope = { ...(await resolveApiToken(token))!, ...PUBLIC }
      tokenId = scope.tokenId
      await setToolAccess(ctx, tokenId, id, "update", "allowed")
    })
    afterEach(() => vi.restoreAllMocks())

    const update = async (args: Record<string, unknown> = {}) => {
      const answer = await runCall(
        ctx,
        await getServer(ctx, id),
        "update",
        args,
        { ...PUBLIC, tokenId },
      )
      return {
        isError: answer.isError === true,
        text: (answer.content as Array<{ text: string }>)[0]!.text,
      }
    }
    /** The one request it made, as the owner reads it. */
    const asked = async () => {
      const rows = await db().permissionRequest.findMany()
      expect(rows.map((row) => row.kind)).toEqual(["service_change"])
      expect(container()!.image).toBe(OLD)
      return (await getPermissionView(ctx, rows[0]!.id, PUBLIC))!.lines
    }

    it("deploys what the choice covers without a request, then looks at nothing for a minute", async () => {
      await setAutoUpdates(ctx, id, TRUST)

      const done = await update()
      expect(done).toMatchObject({ isError: false })
      expect(JSON.parse(done.text)).toMatchObject({ from: OLD, image: NEWER })
      expect(container()!.image).toBe(NEWER)
      expect((await view()).history).toMatchObject([
        { to: NEWER, by: "automatic", outcome: "updated" },
      ])

      const calls = docker.state().calls.length
      expect((await update()).text).toMatch(/looked at nothing/)
      expect(docker.state().calls).toHaveLength(calls)

      const later = Date.now() + 61_000
      vi.spyOn(Date, "now").mockReturnValue(later)
      expect((await update()).text).toMatch(/Nothing new/)
      expect(docker.state().calls.length).toBeGreaterThan(calls)
      expect(await db().permissionRequest.count()).toBe(0)
    })

    it("deploys a digest it names when that is the tag's newest", async () => {
      await setAutoUpdates(ctx, id, TRUST)
      await update({ digest: NEWER.split("@")[1] })
      expect(container()!.image).toBe(NEWER)
      expect(await db().permissionRequest.count()).toBe(0)
    })

    it.each(["off", "paused"])("only asks while they are %s", async (state) => {
      if (state === "paused") {
        await setAutoUpdates(ctx, id, TRUST)
        await pauseAutoUpdates(ctx, id, true)
      }

      expect((await update()).text).toMatch(/Not done yet/)
      expect(await asked()).toContain(`Image after: ${NEWER}`)
      expect(JSON.stringify(docker.state().calls)).not.toContain(
        "verify-attestation",
      )
    })

    it("asks about an image the choice does not cover, saying why", async () => {
      await setAutoUpdates(ctx, id, TRUST)
      docker.update((state) => {
        delete state.provenance[NEWER]
      })

      const { text } = await update()
      expect(text).toMatch(/Not done yet/)
      expect(text).toMatch(/no signed provenance/)
      const lines = await asked()
      expect(lines).toContain(`Image after: ${NEWER}`)
      expect(lines.join("\n")).toMatch(
        /PCP did not deploy it by itself: It has no signed provenance/,
      )
    })

    it("asks about a digest that is not the newest of the tag followed", async () => {
      await setAutoUpdates(ctx, id, TRUST)
      const digest = `sha256:${"c".repeat(64)}`

      expect((await update({ digest })).text).toMatch(/Not done yet/)
      expect(await asked()).toContain(
        `Image after: ghcr.io/example/docs@${digest}`,
      )
    })

    it("asks when the look could not be finished", async () => {
      await setAutoUpdates(ctx, id, TRUST)
      docker.update((state) => {
        state.failCosign = "could not reach the transparency log"
      })

      expect((await update()).text).toMatch(/transparency log/)
      expect((await asked()).join("\n")).not.toMatch(/transparency log/)
    })

    it("says that one did not come up and was taken back, and asks the next time", async () => {
      await setAutoUpdates(ctx, id, TRUST)
      docker.update((state) => {
        state.brokenImages = [NEWER]
        state.images = [OLD]
      })

      const answer = await update()
      expect(answer.isError).toBe(true)
      expect(answer.text).toMatch(/runs the image from before/)
      expect(container()).toMatchObject({ image: OLD, state: "running" })
      expect(await db().permissionRequest.count()).toBe(0)

      const later = Date.now() + 61_000
      vi.spyOn(Date, "now").mockReturnValue(later)
      expect((await update()).text).toMatch(/Not done yet/)
      await asked()
    })

    it.each(["ask", "agent", "blocked"] as const)(
      "deploys nothing at %s, whatever lets the call through",
      async (level) => {
        await setAutoUpdates(ctx, id, TRUST)
        await setToolAccess(ctx, tokenId, id, "update", level)
        const calls = docker.state().calls.length
        const served = (await loadGatewayServers(scope)).find(
          (entry) => entry.id === id,
        )!

        // A blocked one never gets here from an assistant.
        expect(
          served.tools.find((tool) => tool.name === "update"),
        ).toMatchObject({
          access: level === "blocked" ? "blocked" : "allowed",
          tier: "destructive",
        })

        await update()
        await asked()
        expect(JSON.stringify(docker.state().calls.slice(calls))).not.toContain(
          "verify-attestation",
        )
      },
    )
  })

  it("is turned on, paused and off by an assistant's proposal, on the owner's yes alone", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      manageEndpoints: true,
    })
    const scope: GatewayScope = {
      ...(await resolveApiToken(token))!,
      ...PUBLIC,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    const { slug } = await getServer(ctx, id)
    const call = async (name: string, args: Record<string, unknown>) =>
      (
        (await client.callTool(entryCall(name, { server: slug, ...args })))
          .content as Array<{ text: string }>
      )[0]!.text
    const propose = (automatic_updates: unknown, more = {}) =>
      call("change_service", {
        reason: "You release it yourself.",
        automatic_updates,
        ...more,
      })
    const waiting = async () =>
      (
        await db().permissionRequest.findFirstOrThrow({
          where: { kind: "service_change", status: "pending" },
        })
      ).id
    const agree = async () =>
      decidePermission(ctx, await waiting(), "allow_once", PUBLIC)

    expect(await propose({ state: "off" })).not.toMatch(/permissions\//)
    expect(await propose({ state: "on" })).toMatch(/Name the image/)
    expect(
      await propose({ state: "on", ...TRUST }, { container_ports: [1] }),
    ).toMatch(/on its own/)
    expect(await propose({ state: "on", ...TRUST })).toMatch(/permissions\//)
    expect((await view()).choice).toBeNull()

    const shown = (await getPermissionView(ctx, await waiting(), PUBLIC))!
    expect(shown.title).toBe("Let PCP update Docs service by itself?")
    expect(shown.decisions[0]!.label).toBe("Let it update")
    expect(shown.lines).toEqual(
      expect.arrayContaining([
        "Image followed: ghcr.io/example/docs:latest",
        "Built by: .github/workflows/release.yml of github.com/example/docs",
        "For: refs/heads/main",
      ]),
    )
    await agree()
    expect((await view()).choice).toEqual({ ...TRUST, paused: false })

    await propose({ state: "paused" })
    await agree()
    expect((await view()).choice?.paused).toBe(true)
    await propose({ state: "on" })
    await agree()
    expect(await look()).toEqual({ did: "updated" })
    expect(JSON.parse(await call("get_service", {}))).toMatchObject({
      image: NEWER,
      automatic_updates: { state: "on", ...TRUST, held: null },
      update_history: [{ to: NEWER, by: "automatic", outcome: "updated" }],
    })

    // Asked before the owner changed it themselves: nothing is done.
    expect(
      await propose({ state: "off" }, { reason: "No longer released." }),
    ).toMatch(/permissions\//)
    await pauseAutoUpdates(ctx, id, true)
    expect(JSON.stringify(await agree())).toMatch(/changed since/)
    expect((await view()).choice?.paused).toBe(true)
  })
})
