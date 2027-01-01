import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { clientProfile } from "./clients/profiles"
import { sessionKey } from "./clients/sessions"
import type { VaultContext } from "./context"
import { setPersonalNote } from "./definitions"
import { createEndpoint } from "./endpoints"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { setupVault } from "./vault"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

const operations = (names: string[]) =>
  JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Api" },
    servers: [{ url: "https://api.example.com/v1" }],
    paths: Object.fromEntries(
      names.map((name) => [
        `/${name}`,
        {
          get: {
            operationId: name,
            summary: `${name.replace(/([A-Z])/g, " $1").toLowerCase()}.`,
          },
        },
      ]),
    ),
  })

const ids: Record<string, string> = {}

/** Two servers with the owner's notes. */
async function seed() {
  const make = async (name: string, ops: string[], note: string) => {
    const { id } = await createEndpoint(ctx, {
      name,
      description: `${name}: the owner's API.`,
      baseUrl: "https://api.example.com/v1",
      specSource: "upload",
      specText: operations(ops),
      readOnly: false,
      authType: "none",
    })
    await setPersonalNote(ctx, "server", id, note)
    ids[name] = id
  }

  await make(
    "Coolify",
    [
      "listApplications",
      "restartApplication",
      "startApplication",
      "stopApplication",
      "deployApplication",
      "listServers",
    ],
    "plek.je production, cool.de.example.com. Mind the maintenance window on Sundays.",
  )
  await make(
    "Copilot",
    [
      "askCopilot",
      "reviewPullRequest",
      "createTask",
      "listTasks",
      "getTask",
      "cancelTask",
      "listAgents",
      "getUsage",
      "explainCode",
      "fixBuild",
      "copilotStatus",
    ],
    "The organisation's coding assistant, billed per seat.",
  )
}

/** A gateway for one session of an app (none: a client PCP did not detect). */
async function connect(session: string | null) {
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    keepMemories: true,
  })
  const scope = {
    ...(await resolveApiToken(token))!,
    publicUrl: "http://localhost:3000",
    ...(session === null
      ? {}
      : {
          client: {
            profile: clientProfile("claude-ai"),
            detected: clientProfile("claude-ai"),
            chosen: false,
            sessionKey: sessionKey("t", session),
          },
        }),
  }
  const servers = await loadGatewayServers(scope)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, servers).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)

  return async (name: string, args: Record<string, unknown>) =>
    (
      (await client.callTool(entryCall(name, args))).content as Array<{
        text?: string
      }>
    )
      .map((part) => part.text ?? "")
      .join("\n---\n")
}

const NOTE =
  "plek.je production, cool.de.example.com. Mind the maintenance window on Sundays."

describe("the owner's note in search's answers", () => {
  beforeEach(seed)

  it("is said once a session, per server", async () => {
    const say = await connect("one")
    const first = await say("search", { query: "restart application" })
    const second = await say("search", { query: "list servers" })

    expect(first).toContain(`Owner's note on coolify: ${NOTE}`)
    expect(first.match(/Owner's note on/g)).toHaveLength(1)
    // The same server's tools again: its note is not repeated.
    expect(second).toContain("coolify/listServers")
    expect(second).not.toContain("Owner's note")
    // A server the session has not heard of yet still gets its own.
    const copilot = await say("search", { query: "list agents" })
    expect(copilot).toContain("Owner's note on copilot:")
    expect(copilot).not.toContain("Owner's note on coolify")
  })

  it("is not said for a server that was not among the results", async () => {
    const say = await connect("two")
    const found = await say("search", { query: "cancel task" })

    expect(found).not.toContain("Owner's note on coolify")
    // Nothing was said of coolify, so its first result still brings it.
    expect(await say("search", { query: "restart application" })).toContain(
      "Owner's note on coolify",
    )
  })

  it("comes again in a session of its own, with a ref, and when it changed", async () => {
    const say = await connect("three")
    await say("search", { query: "restart application" })

    const elsewhere = await (
      await connect("four")
    )("search", {
      query: "restart application",
    })
    expect(elsewhere).toContain("Owner's note on coolify")

    // A tool's ref always carries it: it is what an assistant reads before a
    // call. The JSON is a text of its own, before the session handle's.
    const [answer] = (
      await say("search", { ref: "coolify/restartApplication" })
    ).split("\n---\n")
    const ref = JSON.parse(answer!)
    expect(ref.ownerNote).toBe(NOTE)

    await setPersonalNote(ctx, "server", ids.Coolify!, "moved to the new host")
    const changed = await (
      await connect("three")
    )("search", {
      query: "restart application",
    })
    expect(changed).toContain("Owner's note on coolify: moved to the new host")
    const again = await (
      await connect("three")
    )("search", {
      query: "restart application",
    })
    expect(again).not.toContain("Owner's note")
  })

  it("is said every time when no client was detected, as there is no session", async () => {
    const say = await connect(null)

    for (const query of ["restart application", "list servers"]) {
      expect(await say("search", { query })).toContain(
        "Owner's note on coolify",
      )
    }
  })
})

describe("a search for a product nothing has", () => {
  it("says so in place of tools that share only a common word", async () => {
    for (const name of ["Cloud", "Panel", "Chat"]) {
      await createEndpoint(ctx, {
        name,
        description: "",
        baseUrl: "https://api.example.com/v1",
        specSource: "upload",
        specText: operations(["createServer", "deleteServer"]),
        readOnly: false,
        authType: "none",
      })
    }

    const say = await connect("five")
    const text = await say("search", { query: "zzqx server" })

    expect(text).toContain('Nothing has "zzqx".')
    expect(text).not.toMatch(/^tool /m)
    expect(text).not.toMatch(/^pcp /m)
    expect(await say("search", { query: "server" })).toMatch(/^pcp /m)
  })
})
