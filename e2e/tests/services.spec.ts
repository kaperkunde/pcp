import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"

import { expect, test } from "@playwright/test"

import {
  startFakeDocker,
  type FakeDocker,
} from "../../lib/core/services/fake-docker"
import { startFakeSsh, type FakeSsh } from "../../lib/core/ssh/fake-server"
import {
  acceptNextDialog,
  addSecret,
  clickHydrated,
  openMoreOptions,
  createToken,
  permissionFrom,
} from "../lib/ui"
import { OWNER_PASSWORD } from "../lib/auth"
import { callTool, toolText } from "../lib/mcp"

// A service, launched by the owner on an SSH server PCP already holds: the
// test SSH server runs each command in a real sh with a fake `docker` on its
// PATH (lib/core/services/fake-docker.ts), and what the "container" serves
// is an HTTP server in this process, at the port the form publishes, which
// PCP reaches through the SSH connection. The launch registers its API
// endpoint in the same step; the secret for its variable reaches the engine
// only through the env file.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const HOST = `Service box ${RUN}`
const NAME = `Docs ${RUN}`
const SECRET = `Docs key ${RUN}`
const VALUE = `sk-docs-${RUN}-value-4096`

let ssh: FakeSsh
let docker: FakeDocker
let http: Server
let port: number
/** A folder of the owner's on the SSH server; no service is given one in /tmp. */
let media: string
/** Where the sessions service's container is published: its MCP server. */
let sessions: Server
let sessionsPort: number
let authorized: string | null = null
/** The first service's own page. */
let docsPage: string

/** The account the sessions service is signed in as; null: signed out. */
let account: string | null = null
const CODE = `code-${RUN}-4f1a9b`

/**
 * A service that signs in to an account, as its MCP server: the three
 * sign-in tools its definition names (signin), answered as JSON text.
 */
function answerSessions(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "POST") {
    response.writeHead(405).end()
    return
  }

  let body = ""
  request.on("data", (chunk: Buffer) => (body += chunk.toString()))
  request.on("end", () => {
    const message = JSON.parse(body) as {
      id?: number
      method: string
      params?: {
        protocolVersion?: string
        name?: string
        arguments?: { code?: string }
      }
    }

    if (message.id === undefined) {
      response.writeHead(202).end()
      return
    }

    const text = (value: unknown, isError = false) => ({
      content: [{ type: "text", text: JSON.stringify(value) }],
      ...(isError ? { isError: true } : {}),
    })
    const call = () => {
      switch (message.params?.name) {
        case "login_status":
          return text({ signed_in: account !== null, email: account })
        case "login_start":
          return text({
            url: `https://claude.ai/oauth/authorize?state=${RUN}`,
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
            next: "Sign in there, then paste the code it gives you.",
          })
        case "login_finish":
          if (message.params.arguments?.code !== CODE) {
            return text({ error: "That code did not work." }, true)
          }
          account = "ada@example.com"
          return text({ signed_in: true, email: account })
        default:
          return text({ error: "No such tool." }, true)
      }
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "sessions", version: "1" },
          }
        : message.method === "tools/list"
          ? {
              tools: ["login_status", "login_start", "login_finish"].map(
                (name) => ({
                  name,
                  inputSchema: { type: "object" },
                  // Its status only reads: PCP reads it by itself.
                  annotations: { readOnlyHint: name === "login_status" },
                }),
              ),
            }
          : message.method === "tools/call"
            ? call()
            : {}

    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
  })
}

/** Lets the stream below send its second event. */
let sendSecond = () => {}

/** What the docs service answers a client that comes by its public address. */
function answerOutside(request: IncomingMessage, response: ServerResponse) {
  switch (request.url) {
    case "/outside/mcp":
      response.writeHead(307, { location: "/outside/mcp/" }).end()
      return
    case "/outside/stream":
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write("data: first\n\n")
      sendSecond = () => response.end("data: second\n\n")
      return
    default: {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        response.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "outside=1",
        })
        response.end(
          JSON.stringify({
            method: request.method,
            url: request.url,
            headers: request.headers,
            body,
          }),
        )
      })
    }
  }
}

test.beforeAll(async () => {
  docker = startFakeDocker()
  media = realpathSync(mkdtempSync(path.resolve("node_modules/pcp-e2e-")))
  writeFileSync(path.join(media, "one.txt"), "one")
  ssh = await startFakeSsh({
    authorizedKey: () => authorized,
    run: docker.run,
    // PCP reaches the service through the SSH connection, at the port it
    // is published on the SSH server's 127.0.0.1.
    allowForwarding: true,
  })
  http = createServer((request, response) => {
    if (request.url?.startsWith("/outside/")) {
      answerOutside(request, response)
      return
    }

    const body =
      request.url === "/openapi.json"
        ? JSON.stringify({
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
        : "{}"
    response.writeHead(200, { "content-type": "application/json" })
    response.end(body)
  })
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  port = (http.address() as AddressInfo).port
  sessions = createServer((request, response) => {
    if (request.url === "/mcp") {
      answerSessions(request, response)
      return
    }

    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise<void>((resolve) => sessions.listen(0, "127.0.0.1", resolve))
  sessionsPort = (sessions.address() as AddressInfo).port
})

test.afterAll(async () => {
  await new Promise<void>((resolve) => http?.close(() => resolve()))
  await new Promise<void>((resolve) => sessions?.close(() => resolve()))
  await ssh?.close()
  docker?.close()
  if (media) rmSync(media, { recursive: true, force: true })
})

test("a service launches on an SSH server and registers its API endpoint", async ({
  page,
}) => {
  // The SSH server, signed in to and its host key pinned.
  await page.goto("/servers/ssh/new")
  await page.getByLabel("Name", { exact: true }).fill(HOST)
  await page.getByLabel("Host", { exact: true }).fill("127.0.0.1")
  await page.getByLabel("Login").fill("deploy")
  await openMoreOptions(page)
  await page.getByLabel("Port").fill(String(ssh.port))
  await page.getByRole("button", { name: "Add SSH server" }).click()
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  authorized = (await page.getByTestId("ssh-public-key").textContent())!
  await page.getByRole("button", { name: "Check sign-in" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "PCP signed in." }),
  ).toBeVisible()

  await addSecret(page, { name: SECRET, value: VALUE })

  await page.goto("/servers/services/new")
  await page.getByLabel("Name", { exact: true }).fill(NAME)
  await page.getByLabel("Description").fill("Turns documents into text.")
  await page
    .getByLabel("SSH server", { exact: true })
    .selectOption({ label: `${HOST} (127.0.0.1)` })
  await page.getByLabel("Definition").fill(
    JSON.stringify({
      image: `ghcr.io/example/docs@sha256:${"a".repeat(64)}`,
      source: "ghcr.io/example/docs:latest",
      ports: [{ container: 5001 }],
      env: [{ name: "API_KEY", required: true }],
      health: { kind: "http", port: 5001, path: "/health" },
      registers: { kind: "openapi", port: 5001, specPath: "/openapi.json" },
    }),
  )
  // Published on the SSH server's own 127.0.0.1 unless chosen otherwise.
  await expect(page.getByLabel("Publish on")).toHaveCount(0)
  await page.getByLabel("The SSH server's port for 5001").fill(String(port))
  await page.getByLabel("API_KEY").selectOption({ label: SECRET })
  await page.getByRole("button", { name: "Launch" }).click()

  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  const card = page.getByTestId("service-card")
  await expect(card).toContainText("Running and healthy")
  await expect(card).toContainText("Serves")

  docsPage = page.url()

  // The value went over standard input, never on a command line.
  expect(docker.state().containers[`pcp-docs-${RUN}`]?.env).toBe(
    `API_KEY=${VALUE}\n`,
  )
  expect(JSON.stringify(docker.commands)).not.toContain(VALUE)

  // Stopped from its page, it says so.
  acceptNextDialog(page)
  await clickHydrated(card.getByRole("button", { name: "Stop" }))
  await expect(card).toContainText("Stopped")
  await clickHydrated(card.getByRole("button", { name: "Start" }))
  await expect(card).toContainText("Running and healthy")

  // A newer image is looked for on a click, and nothing is made again.
  await clickHydrated(
    card.getByRole("button", { name: "Check for a newer image" }),
  )
  await expect(card.getByTestId("newer-image")).toContainText(
    `A newer image of ghcr.io/example/docs:latest: ghcr.io/example/docs@sha256:${"b".repeat(64)}`,
  )
  expect(docker.state().containers[`pcp-docs-${RUN}`]?.image).toBe(
    `ghcr.io/example/docs@sha256:${"a".repeat(64)}`,
  )

  // A folder that is on the SSH server already, given on its page: a missing
  // one is refused with the container left as it was, one that is there is
  // mounted, its files untouched.
  const folders = page.getByTestId("service-folders")
  await clickHydrated(folders.getByRole("button", { name: "Add a folder" }))
  await folders.getByLabel("Folder on the SSH server").fill(`${media}/gone`)
  await folders.getByLabel("Where the service sees it").fill("/media")
  await folders.getByLabel("What it may do there").selectOption("write")
  await folders.getByLabel("Run as the user").check()
  await folders.getByRole("button", { name: "Save folders" }).click()
  await expect(folders.getByRole("alert")).toContainText("PCP makes none")
  await expect(folders.getByLabel("What it may do there")).toHaveValue("write")
  await expect(folders.getByLabel("Run as the user")).toBeChecked()
  expect(docker.state().containers[`pcp-docs-${RUN}`]?.mounts).toEqual([])
  await folders.getByLabel("Run as the user").uncheck()
  await folders.getByLabel("Folder on the SSH server").fill(media)
  await folders.getByRole("button", { name: "Save folders" }).click()
  await expect
    .poll(() => docker.state().containers[`pcp-docs-${RUN}`]?.mounts)
    .toEqual([`type=bind,source=${media},target=/media`])
  await expect(card).toContainText("Running and healthy")
  expect(readdirSync(media)).toEqual(["one.txt"])

  // The endpoint it serves is a server of its own.
  await card.getByRole("link", { name: /Serves/ }).click()
  await expect(page.getByRole("heading", { name: NAME })).toBeVisible()
  await expect(page.getByText("list_things")).toBeVisible()
})

test("a service updates by itself to what the owner's workflow signed", async ({
  page,
}) => {
  const old = `ghcr.io/example/docs@sha256:${"a".repeat(64)}`
  const newer = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`
  const running = () => docker.state().containers[`pcp-docs-${RUN}`]?.image

  await page.goto(docsPage)
  const section = page.getByTestId("service-updates")
  await expect(section).toContainText("Every update asks you.")
  await clickHydrated(section.getByText("Turn on", { exact: true }).first())
  await expect(section.getByLabel("GitHub repository")).toHaveValue(
    "example/docs",
  )
  await section.getByLabel("Workflow").fill("release.yml")
  await section.getByRole("checkbox").check()
  await section.getByRole("button", { name: "Turn on" }).click()
  await expect(section).toContainText("Name the workflow as")
  await section.getByLabel("Workflow").fill(".github/workflows/release.yml")
  await section.getByRole("checkbox").check()
  await section.getByRole("button", { name: "Turn on" }).click()
  await expect(section).toContainText("Built by .github/workflows/release.yml")

  // Not signed yet: held, and the service runs on.
  await section.getByRole("button", { name: "Look now" }).click()
  await expect(section.getByTestId("held-image")).toContainText(newer)
  expect(running()).toBe(old)

  docker.update((state) => {
    state.provenance[newer] = {
      identity:
        "https://github.com/example/docs/.github/workflows/release.yml@refs/heads/main",
      repository: "example/docs",
      ref: "refs/heads/main",
      run: 2,
    }
  })
  await section.getByRole("button", { name: "Look now" }).click()
  await expect(section).toContainText("The last update")
  await expect(section.getByTestId("held-image")).toHaveCount(0)
  expect(running()).toBe(newer)

  await section.getByRole("button", { name: "Pause" }).click()
  await expect(section).toContainText("Paused")
  acceptNextDialog(page)
  await section.getByRole("button", { name: "Turn off" }).click()
  await expect(section).toContainText("Every update asks you.")
})

test("a service is reached from outside at its public address until it is turned off", async ({
  page,
}) => {
  await page.goto(docsPage)
  const section = page.getByTestId("service-public-address")
  await expect(section).toContainText("Not reachable from outside")
  await section.getByRole("checkbox").check()
  await clickHydrated(section.getByRole("button", { name: "Make it public" }))
  const url = (await section
    .getByTestId("public-address-url")
    .textContent())!.trim()
  expect(new URL(url).pathname).toMatch(/^\/services\/[\w-]{43}\/?$/)
  const base = url.replace(/\/$/, "")

  // No session and no token of PCP's; the client's own sign-in goes along,
  // the slash the service sent it to stays, and cookies go neither way.
  const answer = await fetch(`${base}/outside/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer theirs", cookie: "pcp_session=x" },
    body: '{"jsonrpc":"2.0"}',
  })
  expect(answer.status).toBe(200)
  expect(answer.headers.get("set-cookie")).toBeNull()
  expect(answer.headers.get("content-security-policy")).toContain("sandbox")
  const seen = (await answer.json()) as {
    method: string
    url: string
    headers: Record<string, string>
    body: string
  }
  expect(seen).toMatchObject({
    method: "POST",
    url: "/outside/mcp/",
    body: '{"jsonrpc":"2.0"}',
  })
  expect(seen.headers.authorization).toBe("Bearer theirs")
  expect(seen.headers.cookie).toBeUndefined()

  for (const method of ["HEAD", "OPTIONS", "DELETE"]) {
    const other = await fetch(`${base}/outside/thing?a=%2F`, { method })
    expect(other.status).toBe(200)
  }

  // A stream arrives as it is sent: the second event is sent only once the
  // first is here.
  const stream = await fetch(`${base}/outside/stream`)
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  expect((await reader.read()).value).toContain("first")
  sendSecond()
  expect((await reader.read()).value).toContain("second")

  // What it says of its own sign-in is found where clients look for it.
  const { origin, pathname } = new URL(base)
  for (const document of [
    "oauth-protected-resource",
    "oauth-authorization-server",
    "openid-configuration",
  ]) {
    const found = await fetch(
      `${origin}/.well-known/${document}${pathname}/outside/mcp`,
    )
    expect(found.status).toBe(200)
  }

  // Every other address of PCP's still drops a slash at its end.
  const slash = await fetch(`${origin}/servers/services/new/`, {
    redirect: "manual",
  })
  expect(slash.status).toBe(308)
  expect(slash.headers.get("location")).toMatch(/\/servers\/services\/new$/)

  acceptNextDialog(page)
  await clickHydrated(section.getByRole("button", { name: "Turn off" }))
  await expect(section).toContainText("Not reachable from outside")
  expect((await fetch(`${base}/outside/thing`)).status).toBe(404)
})

test("a service that signs in to an account: PCP's own sign-in page takes the code", async ({
  page,
}) => {
  // On the SSH server the first test pinned, at a port of its own.
  await page.goto("/servers/services/new")
  await page.getByLabel("Name", { exact: true }).fill(`Sessions ${RUN}`)
  await page
    .getByLabel("SSH server", { exact: true })
    .selectOption({ label: `${HOST} (127.0.0.1)` })
  await page.getByLabel("Definition").fill(
    JSON.stringify({
      image: `ghcr.io/example/sessions@sha256:${"c".repeat(64)}`,
      ports: [{ container: 8080 }],
      env: [{ name: "MCP_AUTH_TOKEN", required: true, generated: true }],
      health: { kind: "http", port: 8080, path: "/health" },
      registers: {
        kind: "mcp",
        port: 8080,
        path: "/mcp",
        auth: {
          env: "MCP_AUTH_TOKEN",
          header: "Authorization",
          template: "Bearer {{secret}}",
        },
      },
      signin: {
        style: "paste_code",
        status: { tool: "login_status", signed_in: "signed_in", who: "email" },
        start: { tool: "login_start", url: "url", expires: "expires_at" },
        finish: { tool: "login_finish", argument: "code" },
      },
    }),
  )
  await page
    .getByLabel("The SSH server's port for 8080")
    .fill(String(sessionsPort))
  // Its token is PCP's to make: nothing to choose, and the form says so.
  await expect(page.getByLabel("MCP_AUTH_TOKEN")).toHaveCount(0)
  await expect(page.getByTestId("service-made-by-pcp")).toContainText(
    "MCP_AUTH_TOKEN: made by PCP",
  )
  await expect(page.getByTestId("service-form-signin")).toContainText(
    "login_start",
  )
  await page.getByRole("button", { name: "Launch" }).click()

  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  const card = page.getByTestId("service-card")
  await expect(card).toContainText("Running and healthy")
  await expect(card).toContainText("MCP_AUTH_TOKEN: made by PCP")

  // The header its MCP server is called with, changed on its page: tried
  // first, and the container is not made again.
  const auth = page.getByTestId("service-mcp-auth")
  await expect(auth).toContainText("the secret of MCP_AUTH_TOKEN")
  const made = docker.state().calls.filter((call) => call[0] === "run").length
  await clickHydrated(auth.getByLabel("Header"))
  await auth.getByLabel("Header").fill("X-Sessions-Token")
  await auth.getByLabel("Format").fill("{{secret}}")
  await auth.getByRole("button", { name: "Save" }).click()
  await expect(auth).toContainText("PCP read its tools with it.")
  expect(docker.state().calls.filter((call) => call[0] === "run").length).toBe(
    made,
  )

  // Its account, on PCP's own sign-in page.
  await card.getByTestId("service-account").click()
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+\/sign-in$/)
  const signIn = page.getByTestId("service-sign-in")
  // Nothing starts by itself: a reload or a second tab would end the sign-in
  // in progress.
  await expect(signIn).toContainText("Not signed in")
  await expect(signIn.getByTestId("sign-in-link")).toHaveCount(0)
  await clickHydrated(signIn.getByRole("button", { name: "Start signing in" }))
  await expect(signIn).toContainText("Open claude.ai")
  await expect(signIn).toContainText(
    `Sessions ${RUN} says: Sign in there, then paste the code it gives you.`,
  )
  await expect(signIn.getByTestId("sign-in-link")).toHaveAttribute(
    "href",
    `https://claude.ai/oauth/authorize?state=${RUN}`,
  )

  // A wrong code is refused, and says so without the code.
  await signIn.getByLabel("2. Paste the code").fill("not-the-code-123")
  await signIn.getByRole("button", { name: "Sign in" }).click()
  await expect(signIn).toContainText("did not take the code")
  await expect(signIn).not.toContainText("not-the-code-123")

  await signIn.getByLabel("2. Paste the code").fill(CODE)
  await signIn.getByRole("button", { name: "Sign in" }).click()
  await expect(signIn).toContainText("Signed in as ada@example.com")
  await expect(page.getByText(CODE)).toHaveCount(0)

  // Opened again, it reads who is signed in.
  await page.reload()
  await expect(page.getByTestId("service-sign-in")).toContainText(
    "Signed in as ada@example.com",
  )
})

test("a launch that fails is kept: change its port on its page and launch it again", async ({
  page,
}) => {
  // Something else on the SSH server holds the port the form names.
  docker.update((state) => {
    state.busyPorts = [port]
  })
  const name = `Kept ${RUN}`

  await page.goto("/servers/services/new")
  await page.getByLabel("Name", { exact: true }).fill(name)
  await page
    .getByLabel("SSH server", { exact: true })
    .selectOption({ label: `${HOST} (127.0.0.1)` })
  await page.getByLabel("Definition").fill(
    JSON.stringify({
      image: `ghcr.io/example/kept@sha256:${"d".repeat(64)}`,
      ports: [{ container: 8081 }],
      env: [],
      health: { kind: "http", port: 8081, path: "/health" },
      registers: { kind: "none" },
    }),
  )
  // Left empty, PCP picks a free port: the form says so.
  await expect(
    page.getByLabel("The SSH server's port for 8081"),
  ).toHaveAttribute("placeholder", "PCP picks a free port")
  await page.getByLabel("The SSH server's port for 8081").fill(String(port))
  await page.getByRole("button", { name: "Launch" }).click()

  // The service is kept, marked failed, with the reason and its settings.
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  await expect(page.getByTestId("service-failure")).toContainText(
    `Port ${port} on ${HOST}`,
  )
  expect(docker.state().containers[`pcp-kept-${RUN}`]).toBeUndefined()

  // Another port, and launched again: no new approval.
  docker.update((state) => {
    state.busyPorts = []
  })
  await page
    .getByLabel("The SSH server's port for 8081")
    .fill(String(sessionsPort))
  await clickHydrated(page.getByTestId("launch-again"))
  await expect(page.getByTestId("service-card")).toContainText(
    "Running and healthy",
  )
  expect(docker.state().containers[`pcp-kept-${RUN}`]?.publish).toEqual([
    `127.0.0.1:${sessionsPort}:8081`,
  ])
})

test("a service that runs an agent gets its own access to PCP as it launches", async ({
  page,
  baseURL,
}) => {
  const container = `pcp-agent-${RUN}`
  const env = () => docker.state().containers[container]!.env
  const token = () => /^AGENT_TOKEN=(.+)$/m.exec(env())?.[1]

  await page.goto("/servers/services/new")
  await page.getByLabel("Name", { exact: true }).fill(`Agent ${RUN}`)
  await page
    .getByLabel("SSH server", { exact: true })
    .selectOption({ label: `${HOST} (127.0.0.1)` })
  await page.getByLabel("Definition").fill(
    JSON.stringify({
      image: `ghcr.io/example/agent@sha256:${"e".repeat(64)}`,
      ports: [],
      env: [
        { name: "AGENT_URL", pcp: "address" },
        { name: "AGENT_TOKEN", pcp: "token" },
      ],
      health: { kind: "none" },
      registers: { kind: "none" },
    }),
  )
  const access = page.getByTestId("pcp-access")
  await expect(access).toContainText("AGENT_TOKEN")
  await expect(access.getByLabel("PCP's address", { exact: true })).toHaveValue(
    /\/mcp$/,
  )
  await access.getByLabel("Reading tools run without asking").uncheck()

  // A mistyped password makes nothing, and what was chosen stays chosen.
  await access.getByLabel("Your password").fill("not the password")
  await page.getByRole("button", { name: "Launch" }).click()
  await expect(access.getByLabel("Your password")).toHaveValue("")
  await expect(
    access.getByLabel("Reading tools run without asking"),
  ).not.toBeChecked()
  expect(docker.state().containers[container]).toBeUndefined()

  await access.getByLabel("Your password").fill(OWNER_PASSWORD)
  await page.getByRole("button", { name: "Launch" }).click()
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  const card = page.getByTestId("service-pcp-access")
  await expect(card).toContainText(`As Agent ${RUN} sessions`)

  // The token it was handed works at PCP, and is shown nowhere.
  const made = token()!
  expect(await page.content()).not.toContain(made)
  expect(
    toolText(await callTool(baseURL!, made, "list_tools", {})),
  ).toBeTruthy()

  await clickHydrated(
    card.getByRole("button", { name: "Take its access away" }),
  )
  await expect(card).toContainText("It has no access to PCP")
  expect(token()).toBeUndefined()
})

test("an assistant proposes a running service's access to PCP, and the owner gives it with their password", async ({
  page,
  baseURL,
}) => {
  const assistant = await createToken(page, `Proposer ${RUN}`)
  const asked = await callTool(baseURL!, assistant, "change_service", {
    server: `agent-${RUN}-service`,
    pcp_access: true,
    reason: "Its sessions speak in your calls.",
  })
  const { path } = permissionFrom(toolText(asked))

  await page.goto(path)
  await expect(
    page.getByText(`Give Agent ${RUN} service access to PCP?`).first(),
  ).toBeVisible()
  const give = page.getByRole("button", { name: "Give it access" })
  const password = page.getByLabel("Your password")

  await clickHydrated(give)
  // Nothing is sent without the password.
  await expect(password).toBeFocused()
  await password.fill("not the password")
  await give.click()
  await expect(page.getByText(/password/i).last()).toBeVisible()
  await password.fill(OWNER_PASSWORD)
  await expect(give).toBeEnabled()
  await give.click()

  await expect
    .poll(() => docker.state().containers[`pcp-agent-${RUN}`]?.env ?? "")
    .toMatch(/^AGENT_TOKEN=.+$/m)
  await expect(page.getByText(/can use PCP/).first()).toBeVisible()
})
