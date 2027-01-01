import {
  createServer as createHttpServer,
  type RequestListener,
  type Server,
} from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { getServer } from "../servers"
import { closeAllSshConnections } from "../ssh/client"
import { startFakeSsh, type FakeSsh } from "../ssh/fake-server"
import { createSshServer } from "../ssh/hosts"
import { scratchDatabase } from "../test-db"
import {
  autoUpdateService,
  callServerTool,
  launchService,
  publishService,
  readServiceStatus,
  reconcileServices,
  removeService,
  runServiceAction,
  setAutoUpdates,
  syncServerTools,
  updateService,
  updateServiceNow,
} from "../upstream"
import { setupVault } from "../vault"
import { startFakeDocker, type FakeDocker } from "./fake-docker"
import {
  parseServiceDefinition,
  volumeOnHost,
  type ServiceDefinitionInput,
} from "./definition"
import { memoryRoom } from "./engine"
import {
  forgetMovedPorts,
  livePort,
  notePortsGone,
  notePortsMoved,
} from "./moved-ports"
import { forwardToPublished } from "./publication"
import {
  loadService,
  serviceView,
  writeServiceDefinition,
  type ServiceLaunchInput,
} from "./services"

// An update that runs the new container beside the old one. What each image
// serves is an HTTP server of its own, which the SSH server's loopback leads
// to at the port a running container of that image is published on, so a
// request is answered by the container it reached.

const PUBLIC = { publicUrl: "http://localhost:3000" }
const FAST = { ...PUBLIC, timing: { waitMs: 1000, intervalMs: 50 } }
const OLD = `ghcr.io/example/docs@sha256:${"a".repeat(64)}`
const NEW = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`
const SPEC = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Docs", version: "1" },
  paths: {
    "/things": {
      get: {
        operationId: "list_things",
        responses: { "200": { description: "ok" } },
      },
    },
  },
})

let cleanup: () => Promise<void>
let ctx: VaultContext
let ssh: FakeSsh
let docker: FakeDocker
let authorized: string | null
let servers: Record<string, Server>
/** What an image answers instead, by its path. */
let instead: Record<string, Record<string, RequestListener>>
/** The most containers there were at once. */
let most: number
let hostId: string

/** An MCP server with one tool, as JSON answers. */
const answerMcp: RequestListener = (request, response) => {
  let body = ""
  request.on("data", (chunk: Buffer) => (body += chunk.toString()))
  request.on("end", () => {
    const message = body ? JSON.parse(body) : {}

    if (request.method !== "POST" || message.id === undefined) {
      response.writeHead(request.method === "POST" ? 202 : 405).end()
      return
    }

    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "docs", version: "1" },
          }
        : { tools: [{ name: "convert", inputSchema: { type: "object" } }] }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
  })
}

async function serveImage(image: string): Promise<void> {
  const server = createHttpServer((request, response) => {
    const path = request.url ?? ""
    const other = instead[image]?.[path]

    if (other) {
      other(request, response)
    } else if (path === "/mcp") {
      answerMcp(request, response)
    } else {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        path === "/openapi.json" ? SPEC : JSON.stringify({ from: image }),
      )
    }
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  )
  servers[image] = server
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  authorized = null
  servers = {}
  instead = {}
  most = 0
  docker = startFakeDocker()
  docker.update((state) => {
    state.digest = NEW.split("@")[1]!
  })
  await Promise.all([OLD, NEW].map(serveImage))
  ssh = await startFakeSsh({
    authorizedKey: () => authorized,
    run: async (command, stdin) => {
      const result = await docker.run(command, stdin)
      most = Math.max(most, Object.keys(docker.state().containers).length)
      return result
    },
    allowForwarding: true,
    connectTo: (_host, port) => {
      const reached = Object.values(docker.state().containers).find(
        (each) =>
          each.state === "running" && each.publish[0]?.includes(`:${port}:`),
      )
      const server = reached && servers[reached.image]

      return server
        ? { host: "127.0.0.1", port: (server.address() as AddressInfo).port }
        : null
    },
  })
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
  hostId = id
})

afterEach(async () => {
  closeAllSshConnections()
  for (const server of Object.values(servers)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await ssh.close()
  docker.close()
  await cleanup()
})

async function launch(
  change: Partial<ServiceDefinitionInput> = {},
  input: Partial<ServiceLaunchInput> = {},
): Promise<{ id: string; registeredId: string | null }> {
  const launched = await launchService(
    ctx,
    {
      name: "Docs",
      description: "",
      hostId,
      definition: {
        image: OLD,
        source: "ghcr.io/example/docs:latest",
        ports: [{ container: 5001 }],
        health: { kind: "http", port: 5001, path: "/health" },
        registers: {
          kind: "openapi",
          port: 5001,
          specPath: "/openapi.json",
        },
        ...change,
      },
      publish: { address: "127.0.0.1", ports: [{ container: 5001 }] },
      env: {},
      ...input,
    },
    FAST,
  )
  return { id: launched.id, registeredId: launched.registeredId ?? null }
}

const containers = () => docker.state().containers
const names = () => Object.keys(containers())
const imageOf = async (id: string) =>
  (await loadService(ctx, id)).definition.image
const history = async (id: string) =>
  (await serviceView(ctx, id)).updates.history
const list = async (registeredId: string) =>
  callServerTool(
    ctx,
    await getServer(ctx, registeredId),
    "list_things",
    {},
    PUBLIC,
  )
const until = async (ready: () => boolean) => {
  while (!ready()) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe(
  "an update beside the container that runs",
  { timeout: 40_000 },
  () => {
    it("fails no call, lets one under way finish, and ends with one container of the same name", async () => {
      const { id, registeredId } = await launch()
      const port = (await loadService(ctx, id)).publish.ports[0]!.host
      await publishService(ctx, id, PUBLIC)
      const secret = (await serviceView(ctx, id)).publication!.path.split(
        "/",
      )[2]!

      // One call the old container answers only once the new one serves.
      let served = false
      let oldRan: string | undefined
      instead[OLD] = {
        "/things": (_request, response) => {
          void until(() => served).then(async () => {
            await new Promise((resolve) => setTimeout(resolve, 300))
            oldRan = containers()["pcp-docs"]?.state
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify({ from: OLD }))
          })
        },
      }
      const slow = list(registeredId!)
      await new Promise((resolve) => setTimeout(resolve, 200))
      delete instead[OLD]

      let over = false
      const answers: string[] = []
      const calls = (async () => {
        while (!over) {
          const called = await list(registeredId!)
          const said = JSON.stringify(called)
          expect(called.isError, said).not.toBe(true)
          served ||= said.includes(NEW)
          const outside = await forwardToPublished(
            new Request("http://localhost:3000/services/x"),
            { secret, path: "/things", ...PUBLIC },
          )
          answers.push(`${outside.status} ${await outside.text()}`)
        }
      })()
      const result = await updateService(ctx, id, FAST)
      over = true
      await calls

      expect(result).toMatchObject({ image: NEW, changed: true })
      expect(result.status).toMatchObject({ state: "running", upToDate: true })
      expect(result.status.note).toBeUndefined()
      expect(answers.filter((each) => !each.startsWith("200"))).toEqual([])
      expect(answers[0]).toContain(OLD)
      expect(answers.at(-1)).toContain(NEW)
      expect(JSON.stringify(await slow)).toContain(OLD)
      expect(oldRan).toBe("running")

      expect(most).toBe(2)
      expect(names()).toEqual(["pcp-docs"])
      const now = await loadService(ctx, id)
      expect(now.spec.containerName).toBe("pcp-docs")
      expect(now.publish.ports[0]!.host).not.toBe(port)
      expect((await getServer(ctx, registeredId!)).url).toBe(
        `http://127.0.0.1:${now.publish.ports[0]!.host}`,
      )
      expect(await history(id)).toMatchObject([{ outcome: "updated", to: NEW }])

      // And again, from the ports and the name it has now.
      await updateService(ctx, id, FAST, { image: OLD })
      expect(containers()["pcp-docs"]!.image).toBe(OLD)
      expect((await list(registeredId!)).isError).not.toBe(true)
    })

    it.each([
      [
        "exits",
        () =>
          docker.update((state) => {
            state.brokenImages = [NEW]
          }),
        /exited with code 1/,
      ],
      [
        "never gets healthy",
        () => {
          instead[NEW] = {
            "/health": (_request, response) => response.writeHead(503).end(),
          }
        },
        /HTTP 503/,
      ],
      [
        "serves nothing PCP can read",
        () => {
          instead[NEW] = {
            "/openapi.json": (_request, response) => response.end("oops"),
          }
        },
        /could not read its tools/,
      ],
    ])(
      "leaves the old one as it runs when the new one %s",
      async (_what, breakIt, reason) => {
        const { id, registeredId } = await launch()
        const before = [containers(), (await loadService(ctx, id)).publish]
        breakIt()

        const failure = updateService(ctx, id, FAST)
        await expect(failure).rejects.toThrow(
          /was not updated.*went on as before/,
        )
        await expect(failure).rejects.toThrow(reason)

        expect([containers(), (await loadService(ctx, id)).publish]).toEqual(
          before,
        )
        expect(await imageOf(id)).toBe(OLD)
        expect(
          docker.state().calls.filter(([word]) => word === "stop"),
        ).toHaveLength(0)
        expect((await list(registeredId!)).isError).not.toBe(true)
        expect(await history(id)).toMatchObject([
          { outcome: "restored", to: NEW },
        ])
      },
    )

    it("is how PCP updates by itself too, and holds an image that does not work", async () => {
      const { id } = await launch()
      const signed = (run: number) => ({
        identity:
          "https://github.com/example/docs/.github/workflows/release.yml@refs/heads/main",
        repository: "example/docs",
        ref: "refs/heads/main",
        run,
      })
      docker.update((state) => {
        state.provenance = { [OLD]: signed(10), [NEW]: signed(11) }
        state.brokenImages = [NEW]
      })
      await setAutoUpdates(ctx, id, {
        image: "ghcr.io/example/docs:latest",
        repository: "example/docs",
        workflow: ".github/workflows/release.yml",
        ref: "refs/heads/main",
      })
      const before = containers()

      expect(await autoUpdateService(ctx, id, FAST)).toMatchObject({
        did: "held",
        held: { kind: "failed", image: NEW },
      })
      expect(containers()).toEqual(before)
      expect(await imageOf(id)).toBe(OLD)

      // One that works, looked for at once for an assistant.
      const next = `ghcr.io/example/docs@sha256:${"c".repeat(64)}`
      await serveImage(next)
      docker.update((state) => {
        state.digest = next.split("@")[1]!
        state.provenance[next] = signed(12)
      })
      most = 0
      expect(await updateServiceNow(ctx, id, FAST)).toMatchObject({
        did: "updated",
        to: next,
      })
      expect(most).toBe(2)
      expect(names()).toEqual(["pcp-docs"])
      expect(containers()["pcp-docs"]!.image).toBe(next)
    })

    it("moves from the image that ran where the definition pinned the new one already", async () => {
      const { id } = await launch()
      const { definition } = await loadService(ctx, id)
      await writeServiceDefinition(ctx, id, { ...definition, image: NEW })
      docker.update((state) => {
        state.brokenImages = [NEW]
      })

      await expect(updateService(ctx, id, FAST)).rejects.toThrow(/exited/)
      expect(most).toBe(2)
      expect(names()).toEqual(["pcp-docs"])
      expect(containers()["pcp-docs"]).toMatchObject({
        image: OLD,
        state: "running",
      })
      expect(await history(id)).toMatchObject([
        { from: OLD, to: NEW, outcome: "restored" },
      ])

      docker.update((state) => {
        state.brokenImages = []
      })
      await updateService(ctx, id, FAST)
      expect(containers()["pcp-docs"]!.image).toBe(NEW)
      expect((await history(id))[0]).toMatchObject({
        from: OLD,
        to: NEW,
        outcome: "updated",
      })
    })

    it("reads an MCP server's tools from the new one, which may take a while to listen", async () => {
      const { id, registeredId } = await launch({
        health: { kind: "none" },
        registers: { kind: "mcp", port: 5001, path: "/mcp" },
      })
      let tries = 0
      instead[NEW] = {
        "/mcp": (request, response) =>
          ++tries < 3
            ? response.writeHead(502).end()
            : answerMcp(request, response),
      }

      await updateService(ctx, id, FAST)
      expect(tries).toBeGreaterThan(3)
      expect(names()).toEqual(["pcp-docs"])
      expect((await getServer(ctx, registeredId!)).status).toBe("ok")

      instead[OLD] = {
        "/mcp": (_request, response) => response.writeHead(502).end(),
      }
      await expect(
        updateService(ctx, id, FAST, { image: OLD }),
      ).rejects.toThrow(/could not read its tools/)
      expect(containers()["pcp-docs"]!.image).toBe(NEW)
    })

    it("lets a stop meanwhile win", async () => {
      const { id } = await launch()
      let healthy = false
      instead[NEW] = {
        "/health": (_request, response) =>
          response.writeHead(healthy ? 200 : 503).end(),
      }
      const update = updateService(ctx, id, {
        ...PUBLIC,
        timing: { waitMs: 8000, intervalMs: 50 },
      }).catch((error: Error) => error)
      await until(() => names().length === 2)
      await callServerTool(ctx, await getServer(ctx, id), "stop", {}, PUBLIC)
      healthy = true

      expect(((await update) as Error).message).toMatch(/stopped or changed/)
      expect(names()).toEqual(["pcp-docs"])
      expect(containers()["pcp-docs"]).toMatchObject({
        image: OLD,
        state: "exited",
      })
    })
  },
)

describe("an update in the container's place", { timeout: 40_000 }, () => {
  const data = { volumes: [{ name: "data", path: "/data" }] }

  it.each([
    ["it keeps data", data, {}],
    [
      "the owner named its host port",
      {},
      {
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 5001, host: 8123 }],
        },
      },
    ],
  ])("is made while %s: never two at once", async (_why, change, input) => {
    const { id } = await launch(change, input)
    await updateService(ctx, id, FAST)
    expect(most).toBe(1)
    expect(containers()["pcp-docs"]!.image).toBe(NEW)
  })

  it("puts the image from before back when the new one does not come up", async () => {
    const { id } = await launch(data)
    docker.update((state) => {
      state.brokenImages = [NEW]
    })

    await expect(updateService(ctx, id, FAST)).rejects.toThrow(
      /PCP put back what Docs service had .* running as before/,
    )
    expect(most).toBe(1)
    expect(containers()["pcp-docs"]).toMatchObject({
      image: OLD,
      state: "running",
    })
    expect(await imageOf(id)).toBe(OLD)
    expect(await history(id)).toMatchObject([{ outcome: "restored", to: NEW }])
  })

  it("is made where the SSH server lacks the memory for two, and says so", async () => {
    const { id } = await launch()
    docker.update((state) => {
      state.memoryUsed = "900TiB"
    })
    const { status } = await updateService(ctx, id, FAST)
    expect(status.note).toMatch(/too little free memory/)
    expect(most).toBe(1)
    expect(containers()["pcp-docs"]!.image).toBe(NEW)
  })
})

describe("what an update left unfinished", { timeout: 40_000 }, () => {
  const tidy = (round: number) =>
    reconcileServices(ctx, PUBLIC, { now: Date.now() + round * 3_600_000 })

  it("is taken away later: a container that never became the service's", async () => {
    const { id } = await launch()
    docker.update((state) => {
      state.containers["pcp-docs--next"] = {
        ...structuredClone(state.containers["pcp-docs"]!),
        name: "pcp-docs--next",
      }
    })
    await tidy(1)
    expect(names()).toEqual(["pcp-docs"])
    expect((await readServiceStatus(ctx, id, PUBLIC)).state).toBe("running")
  })

  it.each(["failRm", "failRename"] as const)(
    "is finished later when the engine refused (%s), and serves until then",
    async (refuses) => {
      const { id, registeredId } = await launch()
      docker.update((state) => {
        state[refuses] = "Error: the engine is busy"
      })
      const { status } = await updateService(ctx, id, FAST)
      expect(status).toMatchObject({ state: "running", upToDate: true })
      expect(status.note).toMatch(/tries again later/)
      expect((await list(registeredId!)).isError).not.toBe(true)

      docker.update((state) => {
        state[refuses] = null
      })
      await tidy(1)
      expect(names()).toEqual(["pcp-docs"])
      expect(containers()["pcp-docs"]!.image).toBe(NEW)
      expect((await loadService(ctx, id)).spec.containerName).toBe("pcp-docs")
      expect((await list(registeredId!)).isError).not.toBe(true)
    },
  )

  it("is read right when PCP stopped before it wrote the new name", async () => {
    const { id } = await launch()
    docker.update((state) => {
      state.failRename = "Error: the engine is busy"
    })
    await updateService(ctx, id, FAST)
    docker.update((state) => {
      state.failRename = null
      const next = state.containers["pcp-docs--next"]!
      delete state.containers["pcp-docs--next"]
      state.containers["pcp-docs"] = { ...next, name: "pcp-docs" }
    })

    expect((await readServiceStatus(ctx, id, PUBLIC)).state).toBe("running")
    expect((await runServiceAction(ctx, id, "restart", FAST)).state).toBe(
      "running",
    )
    expect((await loadService(ctx, id)).spec.containerName).toBe("pcp-docs")
  })

  it("goes with the service, and another's container of that name stays", async () => {
    const { id } = await launch()
    docker.update((state) => {
      state.containers["pcp-docs--next"] = {
        ...structuredClone(state.containers["pcp-docs"]!),
        name: "pcp-docs--next",
        label: "another",
      }
    })
    await updateService(ctx, id, FAST)
    expect(containers()["pcp-docs"]!.image).toBe(NEW)
    expect(containers()["pcp-docs--next"]!.label).toBe("another")

    docker.update((state) => {
      state.containers["pcp-docs--next"]!.label = id
    })
    await removeService(ctx, id, {}, PUBLIC)
    expect(names()).toEqual([])
  })
})

describe("its parts", () => {
  it("leads a port from before to where it went, and no other", () => {
    const at = (host: number) => ({
      address: "127.0.0.1",
      ports: [{ container: 80, host }],
    })
    notePortsMoved("s", at(1), at(2))
    expect(livePort("s", new Set([2]), 1)).toBe(2)
    expect(livePort("s", new Set([1]), 1)).toBe(1)
    notePortsGone("s", at(1))
    expect(livePort("s", new Set([1]), 1)).toBe(2)
    expect(livePort("s", new Set([2]), 3)).toBeNull()
    expect(livePort("other", new Set([2]), 1)).toBeNull()
    // Back on the first port: it is the service's own again.
    notePortsMoved("s", at(2), at(1))
    expect(livePort("s", new Set([1]), 1)).toBe(1)
    forgetMovedPorts("s")
  })

  it("names a volume by the service's name, whichever container has it", () => {
    expect(volumeOnHost("pcp-docs--next", "data")).toBe("pcp-docs-data")
    expect(parseServiceDefinition({ image: OLD }).volumes).toEqual([])
  })

  it.each([
    ["512MiB / 15.5GiB", 512 * 1024 ** 2],
    ["1.5GB / 16.6GB", 1.5e9],
    ["-- / --", null],
  ])("reads what a container uses: %s", async (usage, used) => {
    const room = await memoryRoom(
      {
        name: "box",
        address: "127.0.0.1",
        exec: async () => ({
          stdout: Buffer.from(
            `${usage}\nMemTotal: 9 kB\nMemAvailable:    1000 kB\n`,
          ),
          stderr: Buffer.alloc(0),
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
        }),
      } as unknown as Parameters<typeof memoryRoom>[0],
      "docker",
      "pcp-docs",
    )
    expect(room).toEqual(used === null ? null : { used, free: 1000 * 1024 })
  })
})
