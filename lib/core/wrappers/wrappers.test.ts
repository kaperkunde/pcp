import { openLevelName, openRequestTool } from "../level-names"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { openWrapperSpec } from "../spec-rows"
import { writeDefinition } from "../definition-rows"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openServer } from "../server-meta"

import { serverNamed, toolNamed } from "../test-servers"

import { createApiToken, resolveApiToken } from "../api-tokens"
import { createBrowserServer } from "../browser/server"
import { MAX_CALLS_PER_RUN } from "../code/limits"
import type { Executor } from "../code/types"
import { DEFAULT_TOOL_ACCESS } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { createEndpoint } from "../endpoints"
import {
  buildGatewayServer,
  buildInstructions,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import { json, startTestApi, type TestApi } from "../openapi/test-api"
import { defaultReviewFeature, writeAgentConfig } from "../agent/config"
import {
  approveByAgent,
  decidePermission,
  defaultExecutor,
  getPermissionView,
} from "../permissions"
import { readServerNote, setPersonalNote } from "../personal-notes"
import { serializeItem } from "../repos/documents"
import { localItem } from "../repos/local"
import { createSecret, readSecretValue } from "../secrets"
import { resolveSecretRef } from "../secret-refs"
import { grantSecretScope } from "../secret-scope"

// Every secret named by name goes through the one resolver (#162): watched
// here, as it is.
vi.mock("../secret-refs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../secret-refs")>()
  return { ...real, resolveSecretRef: vi.fn(real.resolveSecretRef) }
})

/** The uses the resolver was asked for since the last look. */
function resolvedUses(): Set<string> {
  const uses = vi
    .mocked(resolveSecretRef)
    .mock.calls.map(([, , use]) =>
      use.kind === "wrapper_binding" && use.typed ? "typed" : use.kind,
    )
  vi.mocked(resolveSecretRef).mockClear()
  return new Set(uses)
}
import { createMailAccount } from "../mail/accounts"
import { getServer } from "../servers"
import { syncServerTools, withStorageFolder } from "../upstream"
import { createFakeJmap } from "../mail/fake-jmap"
import { writeServer } from "../server-meta"
import { scratchDatabase } from "../test-db"
import {
  catalogueHandle,
  withCallHandle,
  entryCall,
  listEveryTool,
} from "../test-handles"
import { writeToolAccess } from "../tool-access"
import { setToolTier, toolTier, toolTierInfo } from "../tool-tiers"
import { tierNotices } from "../owner-notices"
import { keepBytes, keepResult } from "../tool-results"
import { setupVault } from "../vault"
import { writeFolderLevel } from "../storage/folder-levels"
import { ensureOwnStore } from "../storage/roots"
import { setAssistantPaceBounds, setPacingServer } from "../pacing/config"
import { resetPacing, setPacingClock } from "../pacing/pace"
import { EMPTY_CONFIG, saveResourceConfig } from "../resources/state"
import {
  browserServerIds,
  flowWrapperIds,
  isFlow,
  isFlowTool,
  readDefinition,
} from "./definition"
import { flowSites } from "./flow-sites"
import {
  FLOW_RUN_TIMEOUT_MS,
  MAX_PROGRAM_CHARS,
  WRAPPER_RUN_TIMEOUT_MS,
} from "./limits"
import { callPace, withWrappers, wrapperRunTimeout } from "./run"
import { openTools } from "../tool-rows"
import {
  readGrouping,
  saveGrouping,
  writeGroupLevel,
} from "../tool-groups/rows"

/** The run limits as tests set them; the real ones unless a test says. */
const timeouts = vi.hoisted(() => ({
  wrapper: null as number | null,
  flow: null as number | null,
}))

vi.mock("./limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./limits")>()

  return {
    ...actual,
    get WRAPPER_RUN_TIMEOUT_MS() {
      return timeouts.wrapper ?? actual.WRAPPER_RUN_TIMEOUT_MS
    },
    get FLOW_RUN_TIMEOUT_MS() {
      return timeouts.flow ?? actual.FLOW_RUN_TIMEOUT_MS
    },
  }
})

// Wrappers as an assistant meets them, through the gateway's MCP interface:
// proposed, approved by the owner, called (its program calling a real API
// endpoint on a throwaway server), and what it may and may not reach.

const PUBLIC_URL = "http://localhost:3000"
const KEY = "sk-live-0123456789abcdef"

let cleanup: () => Promise<void>
let ctx: VaultContext
let api: TestApi
let scope: GatewayScope
let endpointId: string
let client: Client | null = null

function spec(origin: string) {
  return JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Things", version: "1" },
    servers: [{ url: origin }],
    paths: {
      "/echo": {
        get: {
          operationId: "echo",
          summary: "Says back what it was sent",
          parameters: [
            {
              name: "key",
              in: "query",
              required: true,
              schema: { type: "string" },
            },
            { name: "q", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/send": {
        post: {
          operationId: "send",
          summary: "Sends a note to people",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    to: { type: "array", items: { type: "string" } },
                    cc: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/count": {
        get: {
          operationId: "count",
          summary: "Counts things",
          responses: { "200": { description: "ok" } },
        },
      },
    },
  })
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  api = await startTestApi((req, res) => json(res, 200, { got: req.url }))
  ;({ id: endpointId } = await createEndpoint(ctx, {
    name: "Things",
    specSource: "upload",
    specText: spec(api.origin),
    readOnly: false,
    authType: "none",
  }))
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
    manageWrappers: true,
  })
  scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  await writeToolAccess(scope.ctx, scope.tokenId, endpointId, "echo", "allowed")
  await writeToolAccess(
    scope.ctx,
    scope.tokenId,
    endpointId,
    "count",
    "allowed",
  )
})

afterEach(async () => {
  await client?.close()
  client = null
  await api.close()
  await cleanup()
  timeouts.wrapper = null
  timeouts.flow = null
  codeExecutor = undefined
  setPacingClock(null)
  resetPacing()
  vi.unstubAllEnvs()
})

/** What runs the programs, when a test replaces it. */
let codeExecutor: Executor | undefined

/** A gateway for the token as it is now, as each request builds one. */
async function connect(): Promise<Client> {
  await client?.close()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    scope,
    await loadGatewayServers(scope),
    codeExecutor ? { codeExecutor } : {},
  ).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

async function call(name: string, args: Record<string, unknown>) {
  const connected = await connect()
  const result = await connected.callTool(
    entryCall(
      name,
      name.startsWith("execute_")
        ? await withCallHandle(connected, args)
        : args,
    ),
  )
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("")

  return { isError: result.isError === true, text }
}

const ECHO_TOOL = {
  name: "lookup",
  description: "Looks a word up, with the key filled in.",
  input_schema: {
    type: "object",
    properties: { word: { type: "string" } },
    required: ["word"],
  },
  program:
    'const answer = await pcp.call("things", "echo", { key: { $secret: "Things key" }, q: args.word }); return answer',
  calls: ["things/echo"],
  replaces: ["things/echo"],
}

async function newestRequest() {
  return db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })
}

/** Proposes the echo wrapper and has the owner agree, typing the key in. */
async function approvedWrapper(
  tool: typeof ECHO_TOOL & {
    annotations?: Record<string, boolean>
    output_schema?: Record<string, unknown>
  } = ECHO_TOOL,
  extra: Record<string, unknown> = {},
) {
  const asked = await call("create_wrapper", {
    name: "Lookup",
    description: "Things, simpler.",
    tools: [tool],
    secrets: [{ secret: "Things key", tool: "things/echo", argument: "/key" }],
    ...extra,
  })
  expect(asked.text).toContain("Not done yet")
  const row = await newestRequest()
  const result = await decidePermission(ctx, row.id, "allow_once", {
    publicUrl: PUBLIC_URL,
    secretValue: KEY,
  })
  expect(result.isError).not.toBe(true)

  return openServer(
    ctx,
    await db().mcpServer.findFirstOrThrow({ where: { kind: "wrapper" } }),
  )
}

describe("proposing a wrapper", () => {
  it("offers the wrapper tools only to a token allowed to propose them", async () => {
    const { tools } = await listEveryTool(await connect())
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "get_wrapper",
        "list_wrappers",
        "create_wrapper",
        "update_wrapper",
        "delete_wrapper",
      ]),
    )

    scope = { ...scope, manageWrappers: false }
    const without = await listEveryTool(await connect())
    expect(without.tools.map((tool) => tool.name)).not.toContain(
      "create_wrapper",
    )
    expect(buildInstructions([], { manageWrappers: true })).toContain(
      "create_wrapper",
    )
  })

  it("writes nothing until the owner agrees, and shows them every program and secret", async () => {
    const asked = await call("create_wrapper", {
      name: "Lookup",
      tools: [ECHO_TOOL],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")
    expect(asked.text).toContain('type the value of the secret "Things key"')
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(0)

    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })

    expect(row.kind).toBe("wrapper_change")
    expect(view!.wrapper!.tools[0]).toMatchObject({
      name: "lookup",
      status: "new",
      program: ECHO_TOOL.program,
      calls: ["things/echo"],
      replaces: ["things/echo"],
    })
    expect(view!.wrapper!.secrets).toEqual([
      expect.objectContaining({
        secret: "Things key",
        tool: "things/echo",
        argument: "/key",
        url: api.origin,
        isNew: true,
      }),
    ])
    expect(view!.warning).toContain('"Things key"')
    expect(view!.secretToEnter).toMatchObject({ name: "Things key" })
  })

  it("refuses a program that does not compile, and a call it does not declare", async () => {
    const broken = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, program: "return (" }],
    })
    expect(broken.isError).toBe(true)
    expect(broken.text).toContain("does not compile")

    const unknown = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, calls: ["things/nope"], replaces: [] }],
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain("things has no tool called nope")
  })

  it("refuses a secret going to a tool no wrapper tool calls", async () => {
    const result = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, calls: ["things/count"], replaces: [] }],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("none of the wrapper's tools calls")
  })

  it("refuses a tool the token is blocked from", async () => {
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      endpointId,
      "echo",
      "blocked",
    )
    const result = await call("create_wrapper", {
      name: "Lookup",
      tools: [ECHO_TOOL],
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("not a tool this token may use")
  })

  it("never lets a wrapper call a wrapper", async () => {
    await approvedWrapper()
    const result = await call("create_wrapper", {
      name: "Again",
      tools: [
        {
          ...ECHO_TOOL,
          calls: ["lookup/lookup"],
          replaces: [],
          program: 'return pcp.call("lookup", "lookup", { word: "x" })',
        },
      ],
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("never a wrapper's")
  })
})

describe("a wrapper's new secret (#162)", () => {
  it("is named through the resolver as a wrapper's place, and made by PCP on the owner's Have PCP make it", async () => {
    resolvedUses()
    const asked = await call("create_wrapper", {
      name: "Lookup",
      description: "Things, simpler.",
      tools: [ECHO_TOOL],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.secretToEnter).toMatchObject({
      name: "Things key",
      exists: false,
      defaultRecipe: { format: "alphanumeric", length: 48 },
    })

    const done = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      generate: view.secretToEnter!.defaultRecipe,
    })

    expect(done.isError).not.toBe(true)
    expect(resolvedUses()).toEqual(new Set(["wrapper_binding"]))
    const definition = readDefinition(
      openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
        .definition,
    )
    const value = await readSecretValue(ctx, definition.secrets[0]!.secretId!)
    expect(value).toMatch(/^[A-Za-z0-9]{48}$/)
    expect(JSON.stringify(done)).toContain("PCP made the value")
    expect(JSON.stringify(done)).not.toContain(value)
  })
})

describe("calling a wrapper's tool", () => {
  it("runs the program with the secret put in, and never shows it", async () => {
    const wrapper = await approvedWrapper()
    expect(wrapper.slug).toBe("lookup")

    // Its own level asks first, like any new tool.
    const asked = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })
    expect(asked.text).toContain("Not done yet")

    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(false)
    expect(result.text).toContain("q=hello")
    expect(result.text).toContain("[redacted]")
    expect(result.text).not.toContain(KEY)
    // The API got the key itself.
    expect(api.requests.at(-1)!.url).toContain(`key=${KEY}`)
  })

  it("says, when it fails, the run, why, and the calls that change things that completed", async () => {
    const { id: notesId } = await createEndpoint(ctx, {
      name: "Notes",
      specSource: "upload",
      specText: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Notes", version: "1" },
        servers: [{ url: api.origin }],
        paths: {
          "/notes": {
            post: {
              operationId: "add_note",
              summary: "Adds a note",
              responses: { "200": { description: "ok" } },
            },
          },
        },
      }),
      readOnly: false,
      authType: "none",
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      notesId,
      "add_note",
      "allowed",
    )
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program: `
        await pcp.call("things", "echo", { key: { $secret: "Things key" }, q: args.word })
        await pcp.call("notes", "add_note", {})
        console.log("noted")
        throw new Error("then it broke")
      `,
      calls: ["things/echo", "notes/add_note"],
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("lookup/lookup failed: Error: then it broke")
    expect(result.text).toContain("It printed:\nnoted")
    expect(result.text).toMatch(
      /Run run_[0-9a-f]{16}: failed\. Exit reason: uncaught error\./,
    )
    // The read is not listed; the note it added is.
    expect(result.text).toContain(
      "Calls that change things and completed:\n- notes/add_note: ok",
    )
    expect(result.text).not.toContain("things/echo")
    expect(result.text).toContain("Some of this run may have taken effect")
    expect(result.text).not.toContain(KEY)
  })

  it("checks the arguments against the tool's schema", async () => {
    const wrapper = await approvedWrapper()
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: {},
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('"word" is missing')
    expect(api.requests).toHaveLength(0)
  })

  it("refuses a secret in a place the owner did not allow, before anything is sent", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program:
        'return await pcp.call("things", "echo", { key: "x", q: { $secret: "Things key" } })',
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('has not allowed the secret "Things key"')
    expect(api.requests).toHaveLength(0)
  })

  it("never sends a secret's login name to anything but a page", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program:
        'return await pcp.call("things", "echo", { key: { $secret: "Things key", part: "username" }, q: args.word })',
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("goes only into a page")
    expect(api.requests).toHaveLength(0)
  })

  it("refuses a call its tool does not list", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program: 'return await pcp.call("things", "count", {})',
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("things/count is not one of them")
    expect(api.requests).toHaveLength(0)
  })

  it("refuses a placeholder for a kept value in a call that changes things, before anything is sent (#206)", async () => {
    // A program that writes back text an answer showed it masked (made
    // up as it runs: create_wrapper refuses the placeholder written out).
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program:
        'return await pcp.call("things", "echo", { key: { $secret: "Things key" }, q: "the AI [" + "kept: e6374ae0-96d2] " + args.word })',
    })
    await setToolTier(ctx, endpointId, "echo", "write")
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "workgroup" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("things/echo was not called")
    expect(result.text).toContain("[kept: e6374ae0-96d2]")
    expect(api.requests).toHaveLength(0)

    // The wrapper's own tool is Write now too: refused on the way in.
    const handed = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "[kept: e6374ae0-96d2]" },
    })

    expect(handed.isError).toBe(true)
    expect(handed.text).toContain("lookup/lookup was not called")

    // A tool that only reads takes the text as it is.
    await setToolTier(ctx, endpointId, "echo", "read")
    const read = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "workgroup" },
    })

    expect(read.isError).toBe(false)
    expect(api.requests).toHaveLength(1)
  })

  it("asks the owner to put a kept value back in a call it makes, and puts it back on their yes (#208)", async () => {
    const value = "tok_8f3KdPq2ZxW91mLr"
    const { id } = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: value,
      mediaType: "text/plain",
      passOnly: true,
    })
    // The program builds the placeholder itself, from text it read.
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program:
        'return await pcp.call("things", "echo", { key: "plain", q: "the AI [" + "kept: " + args.word + "] workgroup" })',
    })
    await setToolTier(ctx, endpointId, "echo", "write")
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const asked = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: id },
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("calls things/echo, which needs the owner")
    expect(asked.text).toContain("with your kept values put back")
    expect(api.requests).toHaveLength(0)

    const request = await newestRequest()
    expect(request).toMatchObject({ kind: "call", restoreKept: true })
    expect(request.serverId).toBe(endpointId)
    await decidePermission(ctx, request.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(api.requests).toHaveLength(1)
    expect(api.requests[0]!.url).toContain(`q=the%20AI%20${value}%20workgroup`)

    // The wrapper's call is held back as any repeat of a call that asked
    // (calls/guard.ts); made again on purpose, the program's call is
    // answered with that run, masked.
    const held = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: id },
    })
    expect(held.text).toContain("The owner allowed it and it ran")
    const again = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: id },
      rerun: true,
      reason: "The owner allowed the call it stopped at.",
    })
    expect(again.isError).toBe(false)
    expect(again.text).toContain(`[kept: ${id}]`)
    expect(again.text).not.toContain(value)
    expect(api.requests).toHaveLength(1)
  })

  it("never takes a secret placeholder from an assistant", async () => {
    await approvedWrapper()
    const result = await call("execute_destructive", {
      server: "things",
      tool: "echo",
      arguments: { key: { $secret: "Things key" } },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("not taken from you")
    expect(api.requests).toHaveLength(0)
  })

  it("asks while a tool it calls asks, and runs it once the owner allows the call", async () => {
    const wrapper = await approvedWrapper(ECHO_TOOL, { call_levels: "token" })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    await writeToolAccess(scope.ctx, scope.tokenId, endpointId, "echo", "ask")

    const listed = await call("list_tools", { server: "lookup" })
    expect(listed.text).toMatch(/lookup.*ask/)

    const asked = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hi" },
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.lines.join("\n")).toContain("which may call: things/echo")
    // An approved run calls an asking tool as often as its program does.
    expect(view!.lines.join("\n")).toContain(
      `may call it as often as it does (at most ${MAX_CALLS_PER_RUN} calls in all)`,
    )

    const ran = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(ran.isError).not.toBe(true)
    const outcome = await call("check_permission", { id: row.id })
    expect(outcome.text).toContain("q=hi")
    expect(outcome.text).not.toContain(KEY)
  })

  it("is blocked for a token wherever a tool it calls is", async () => {
    const wrapper = await approvedWrapper(ECHO_TOOL, { call_levels: "token" })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      endpointId,
      "echo",
      "blocked",
    )

    // Described before, so its handle is genuine; blocked now all the same.
    const result = await call("execute_destructive", {
      call_handle: await catalogueHandle(scope, "lookup", "lookup"),
      arguments: { word: "hi" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("blocked")
  })
})

describe("what a wrapper replaces", () => {
  it("leaves the replaced tool out of search and lists, still callable", async () => {
    const before = await call("search", { query: "says back" })
    expect(before.text).toContain("things/echo")

    await approvedWrapper()

    const search = await call("search", { query: "says back" })
    expect(search.text).not.toContain("things/echo")
    const listed = await call("list_tools", { server: "things" })
    expect(listed.text).not.toContain("echo")
    expect(listed.text).toContain("count")
    const described = await call("describe", {
      server: "things",
      tool: "echo",
    })
    expect(described.text).toContain('"replacedBy": "lookup/lookup"')

    const direct = await call("execute_destructive", {
      server: "things",
      tool: "echo",
      arguments: { key: "mine", q: "x" },
    })
    expect(direct.isError).toBe(false)
  })
})

describe("list_wrappers", () => {
  it("gives each tool with what it calls, and only those that call a server or tool", async () => {
    await approvedWrapper()
    const listed = async (args: Record<string, unknown> = {}) =>
      JSON.parse((await call("list_wrappers", args)).text) as {
        wrappers: Array<{ slug: string; tools: unknown[] }>
      }
    const all = await listed()

    expect(all.wrappers).toEqual([
      {
        name: expect.any(String),
        slug: "lookup",
        tools: [{ name: "lookup", calls: ["things/echo"] }],
      },
    ])
    expect(await listed({ calls: "things" })).toEqual(all)
    expect(await listed({ calls: "things/echo" })).toEqual(all)

    for (const calls of ["thing", "things/ech", "things/count", "lookup"]) {
      expect(await listed({ calls }), calls).toEqual({ wrappers: [] })
    }

    // Only the wrappers the token sees.
    scope = { ...scope, serverIds: [] }
    expect(await listed()).toEqual({ wrappers: [] })
  })
})

describe("changing a wrapper", () => {
  it("shows the change before and after, and makes it only as it was asked", async () => {
    await approvedWrapper()
    const read = await call("get_wrapper", { wrapper: "lookup" })
    expect(read.text).toContain('"program"')
    expect(read.text).not.toContain(KEY)

    const asked = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [{ ...ECHO_TOOL, program: 'return "changed"' }],
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.wrapper!.tools[0]).toMatchObject({
      status: "changed",
      program: 'return "changed"',
      previousProgram: ECHO_TOOL.program,
    })
    // The binding the owner approved keeps its secret: nothing to type in.
    expect(view!.secretToEnter).toBeNull()

    // A change the owner makes in between wins: the request no longer applies.
    for (const { id } of await db().mcpServer.findMany({
      where: { kind: "wrapper" },
    })) {
      await writeServer(ctx, id, { description: "Changed by the owner." })
    }
    const stale = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(stale.isError).toBe(true)
    expect(JSON.stringify(stale.content)).toContain("has changed since")
  })

  it("takes a tool's program as edits, shows the whole program, and makes it as shown (#215)", async () => {
    await approvedWrapper()
    const before = await db().permissionRequest.count()

    const asked = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          name: "lookup",
          program_edits: [
            { old: "q: args.word", new: "q: args.word.trim()" },
            { old: "return answer", new: "return { answer }" },
            // On what the edit before it made.
            { old: "args.word.trim()", new: "args.word.trim().toLowerCase()" },
          ],
        },
      ],
    })
    expect(asked.text).toContain("Not done yet")
    expect(await db().permissionRequest.count()).toBe(before + 1)

    const edited =
      'const answer = await pcp.call("things", "echo", { key: { $secret: "Things key" }, q: args.word.trim().toLowerCase() }); return { answer }'
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    // The program in full and the one before it, for the diff; the rest of
    // the tool as it was.
    expect(view!.wrapper!.tools[0]).toMatchObject({
      name: "lookup",
      status: "changed",
      program: edited,
      previousProgram: ECHO_TOOL.program,
      description: ECHO_TOOL.description,
      calls: ["things/echo"],
      replaces: ["things/echo"],
    })

    const done = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(done.isError, JSON.stringify(done)).not.toBe(true)
    const tool = readDefinition(
      openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
        .definition,
    ).tools[0]!
    expect(tool.program).toBe(edited)
    expect(tool.description).toBe(ECHO_TOOL.description)
    expect(tool.replaces.map((ref) => ref.tool)).toEqual(["echo"])
  })

  it("refuses program edits that miss, before anything asks (#215)", async () => {
    await approvedWrapper()
    const before = await db().permissionRequest.count()

    const missing = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          name: "lookup",
          program_edits: [
            { old: "return answer", new: "return { answer }" },
            { old: "return answer", new: "return [answer]" },
          ],
        },
      ],
    })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain(
      "lookup's program_edits[1] (the 2nd): its old text is not in the program",
    )

    const twice = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [{ name: "lookup", program_edits: [{ old: "answer", new: "a" }] }],
    })
    expect(twice.isError).toBe(true)
    expect(twice.text).toContain(
      "lookup's program_edits[0] (the 1st): its old text is in the program 2 times",
    )

    const noTool = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [{ name: "other", program_edits: [{ old: "answer", new: "a" }] }],
    })
    expect(noTool.isError).toBe(true)
    expect(noTool.text).toContain("lookup has no tool called other to edit")

    expect(await db().permissionRequest.count()).toBe(before)
  })

  it("refuses program with program_edits, and a whole tool without its parts (#215)", async () => {
    await approvedWrapper()
    const before = await db().permissionRequest.count()

    const both = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          ...ECHO_TOOL,
          program_edits: [{ old: "return answer", new: "return 1" }],
        },
      ],
    })
    expect(both.isError).toBe(true)
    expect(both.text).toContain('"tools/0/program" is not allowed')

    const neither = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [{ name: "lookup", description: "Only this." }],
    })
    expect(neither.isError).toBe(true)
    expect(neither.text).toContain('"tools/0/program" is missing')

    const { description: _description, ...noDescription } = ECHO_TOOL
    const whole = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [noDescription],
    })
    expect(whole.isError).toBe(true)
    expect(whole.text).toContain("description")

    expect(await db().permissionRequest.count()).toBe(before)
  })

  it("checks an edited program as it checks a whole one (#215)", async () => {
    await approvedWrapper()
    const before = await db().permissionRequest.count()

    const broken = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          name: "lookup",
          program_edits: [{ old: "return answer", new: "return answer)" }],
        },
      ],
    })
    expect(broken.isError).toBe(true)
    expect(broken.text).toContain("lookup's program does not compile")

    const tooLong = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          name: "lookup",
          program_edits: [
            {
              old: "return answer",
              new: `return answer // ${"x".repeat(MAX_PROGRAM_CHARS - 50)}`,
            },
          ],
        },
      ],
    })
    expect(tooLong.isError).toBe(true)
    expect(tooLong.text).toContain("characters; a wrapper's tool has")

    expect(await db().permissionRequest.count()).toBe(before)
  })

  it("deletes a wrapper only when the owner agrees, keeping the request", async () => {
    await approvedWrapper()
    await call("delete_wrapper", { wrapper: "lookup" })
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(1)

    const row = await newestRequest()
    await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })

    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(0)
    expect(
      await db().permissionRequest.findUnique({ where: { id: row.id } }),
    ).toMatchObject({ status: "executed" })
  })

  it("uses a secret the owner holds by name, with nothing to type in", async () => {
    await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Things key",
      value: KEY,
    })
    await call("create_wrapper", {
      name: "Lookup",
      tools: [ECHO_TOOL],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
    })
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })

    expect(view!.secretToEnter).toBeNull()
    expect(view!.wrapper!.secrets[0]!.isNew).toBe(false)
  })
})

describe("another wrapper of a definition, a definition of its own, and the owner's note", () => {
  async function approveNewest(secretValue?: string) {
    const row = await newestRequest()
    // Another wrapper of a definition names the first one's secret, outside
    // its scope until the owner ticks "Also allow" (#162).
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    return decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      ...(secretValue ? { secretValue } : {}),
      alsoAllow: view!.alsoAllows.map((also) => also.key),
    })
  }

  /** The approved wrapper, and another of its definition. */
  async function twoOfOne() {
    const first = await approvedWrapper()
    await call("create_wrapper", { name: "Lookup two", definition: "lookup" })
    expect((await approveNewest()).isError).not.toBe(true)
    const second = await serverNamed(ctx, "Lookup two")
    return { first, second }
  }

  it("asks to also allow a secret for every wrapper of the definition a change reaches, and keeps only those (#162)", async () => {
    const { first, second } = await twoOfOne()
    const other = await createSecret(ctx, { name: "Other key", value: "o" })
    const thingsRows = () =>
      db().secretScope.count({
        where: { secret: { kind: "text" }, NOT: { secretId: other.id } },
      })
    const thingsBefore = await thingsRows()
    // Granted for the first already: a scope that covers it by grant.
    await grantSecretScope(ctx, other.id, first.id)

    const asked = await call("update_wrapper", {
      wrapper: first.slug,
      tools: [ECHO_TOOL],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
        { secret: "Other key", tool: "things/echo", argument: "/q" },
      ],
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!

    // The change is copied to the second too, which the scope does not cover.
    expect(view.alsoAllows).toEqual([
      {
        key: `also:${other.id}:${second.id}`,
        secretId: other.id,
        secretName: "Other key",
        consumerId: second.id,
        consumer: "Lookup two",
      },
    ])

    const unticked = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      alsoAllow: [],
    })
    expect(unticked.isError).toBe(true)
    expect((unticked.content as Array<{ text?: string }>)[0]!.text).toMatch(
      /also lets Lookup two use your secret "Other key"/,
    )

    const done = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      alsoAllow: [`also:${other.id}:${second.id}`],
    })
    expect(done.isError, JSON.stringify(done)).not.toBe(true)
    expect(
      (
        await db().secretScope.findMany({
          where: { secretId: other.id },
          select: { serverId: true },
        })
      )
        .map((each) => each.serverId)
        .sort(),
    ).toEqual([first.id, second.id].sort())
    // The other secret the wrapper uses got no row it was not shown.
    expect(await thingsRows()).toBe(thingsBefore)
  })

  it("proposes another wrapper of a definition with its programs in full, and makes it as shown", async () => {
    const first = await approvedWrapper()

    const asked = await call("create_wrapper", {
      name: "Lookup two",
      definition: "lookup",
      note: "For the second account.",
    })

    expect(asked.text).toContain("Not done yet")
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(1)
    const row = await newestRequest()
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(row.kind).toBe("wrapper_change")
    expect(view.title).toBe("Add the wrapper Lookup two, another of Lookup?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Another wrapper of Lookup, beside lookup: it shares their programs, calls, secret places and tool descriptions, so a change to those changes every one of them",
        "Your note on it, which every assistant that sees it reads as yours:\nFor the second account.",
      ]),
    )
    expect(view.wrapper!.tools[0]).toMatchObject({
      name: "lookup",
      status: "new",
      program: ECHO_TOOL.program,
    })
    expect(view.wrapper!.secrets[0]).toMatchObject({
      secret: "Things key",
      isNew: false,
    })
    expect(view.secretToEnter).toBeNull()

    expect((await approveNewest()).isError).not.toBe(true)
    const second = await serverNamed(ctx, "Lookup two")
    const firstSpec = await db().wrapperSpec.findUniqueOrThrow({
      where: { serverId: first.id },
    })
    expect(second.definitionId).toBe(first.definitionId)
    expect(second.description).toBe("Things, simpler.")
    expect(
      (
        await db().wrapperSpec.findUniqueOrThrow({
          where: { serverId: second.id },
        })
      ).hash,
    ).toBe(firstSpec.hash)
    expect(readServerNote(ctx, second)).toBe("For the second account.")
    expect(
      await db().apiTokenToolAccess.count({ where: { serverId: second.id } }),
    ).toBe(0)
  })

  it("takes nothing of the program from the assistant, and makes nothing once the definition changed", async () => {
    await approvedWrapper()

    for (const extra of [
      { tools: [ECHO_TOOL] },
      { description: "Mine." },
      { call_levels: "token" },
    ]) {
      const refused = await call("create_wrapper", {
        name: "Lookup two",
        definition: "lookup",
        ...extra,
      })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("are that wrapper's")
    }

    const unknown = await call("create_wrapper", {
      name: "Lookup two",
      definition: "things",
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toMatch(
      /No wrapper called things that this token sees/,
    )

    await call("create_wrapper", { name: "Lookup two", definition: "lookup" })
    for (const { id } of await db().mcpServer.findMany({
      where: { kind: "wrapper" },
    })) {
      await writeServer(ctx, id, { description: "Changed by the owner." })
    }
    for (const { id } of await db().serverDefinition.findMany()) {
      await writeDefinition(ctx, id, { description: "Changed by the owner." })
    }
    const stale = await approveNewest()
    expect(JSON.stringify(stale)).toMatch(/has changed since this was asked/)
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(1)
  })

  it("detaches a wrapper only when the owner agrees, and only as it was", async () => {
    const { first, second } = await twoOfOne()

    const asked = await call("update_wrapper", {
      wrapper: second.slug,
      detach: true,
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(openRequestTool(ctx, row)).toBe("update_wrapper")
    expect(view.title).toBe("Detach the wrapper Lookup two?")
    expect(view.lines).toContain("Shares its definition with: lookup")
    expect(
      openServer(
        ctx,
        await db().mcpServer.findUniqueOrThrow({ where: { id: second.id } }),
      ).definitionId,
    ).toBe(first.definitionId)

    expect((await approveNewest()).isError).not.toBe(true)
    const detached = openServer(
      ctx,
      await db().mcpServer.findUniqueOrThrow({
        where: { id: second.id },
      }),
    )
    expect(detached.definitionId).not.toBe(first.definitionId)
    expect(
      openServer(
        ctx,
        await db().mcpServer.findUniqueOrThrow({ where: { id: first.id } }),
      ).definitionId,
    ).toBe(first.definitionId)

    // The same detach again is held back as a repeat (it was done);
    // made again on purpose, it finds nothing left to detach from.
    const repeat = await call("update_wrapper", {
      wrapper: second.slug,
      detach: true,
    })
    expect(repeat.text).toContain("Not run again: pcp/update_wrapper")
    const again = await (
      await connect()
    ).callTool({
      name: "execute_destructive",
      arguments: {
        tool: "update_wrapper",
        arguments: { wrapper: second.slug, detach: true },
        rerun: true,
        reason: "Checking it is detached.",
      },
    })
    const alone = {
      isError: again.isError === true,
      text: (again.content as Array<{ text?: string }>)
        .map((part) => part.text ?? "")
        .join(""),
    }
    expect(alone.isError).toBe(true)
    expect(alone.text).toContain("only wrapper of its definition")
  })

  it("detaches nothing when the wrapper changed after the owner was asked", async () => {
    const { second } = await twoOfOne()
    await call("update_wrapper", { wrapper: second.slug, detach: true })
    await writeServer(ctx, second.id, { name: "Renamed by the owner" })

    const stale = await approveNewest()

    expect(JSON.stringify(stale)).toContain("has changed since")
  })

  it("proposes the owner's note, writes it only as shown, and never into a repository document", async () => {
    const wrapper = await approvedWrapper()

    const mixed = await call("update_wrapper", {
      wrapper: "lookup",
      note: "Mine.",
      name: "Other",
    })
    expect(mixed.isError).toBe(true)
    expect(mixed.text).toContain("note goes in a call of its own")
    const notOne = await call("update_wrapper", {
      wrapper: "things",
      note: "Mine.",
    })
    expect(notOne.isError).toBe(true)
    expect(notOne.text).toContain("things is not a wrapper")
    const twoLines = await call("update_wrapper", {
      wrapper: "lookup",
      note: "One\nTwo",
    })
    expect(twoLines.isError).toBe(true)

    const asked = await call("update_wrapper", {
      wrapper: "lookup",
      note: "The SECRET-ACCOUNT one.",
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    expect(row.kind).toBe("note_change")
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.title).toBe("Save this as your note on Lookup?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Your note now: none",
        "Your note after, which every assistant that sees this server reads as yours:\nThe SECRET-ACCOUNT one.",
      ]),
    )
    expect(
      readServerNote(
        ctx,
        openServer(
          ctx,
          await db().mcpServer.findUniqueOrThrow({ where: { id: wrapper.id } }),
        ),
      ),
    ).toBeNull()

    expect((await approveNewest()).isError).not.toBe(true)
    expect(
      readServerNote(
        ctx,
        openServer(
          ctx,
          await db().mcpServer.findUniqueOrThrow({ where: { id: wrapper.id } }),
        ),
      ),
    ).toBe("The SECRET-ACCOUNT one.")
    const { document } = await localItem(ctx, "wrapper", wrapper.id)
    expect(Object.values(serializeItem(document)).join("\n")).not.toContain(
      "SECRET-ACCOUNT",
    )
  })

  it("writes no note over one the owner changed after being asked", async () => {
    const wrapper = await approvedWrapper()
    await call("update_wrapper", { wrapper: "lookup", note: "Proposed." })
    await setPersonalNote(ctx, "server", wrapper.id, "The owner's own.")

    const stale = await approveNewest()

    expect(JSON.stringify(stale)).toContain("changed since this was asked")
    expect(
      readServerNote(
        ctx,
        openServer(
          ctx,
          await db().mcpServer.findUniqueOrThrow({ where: { id: wrapper.id } }),
        ),
      ),
    ).toBe("The owner's own.")
  })
})

describe("what an assistant can set", () => {
  it("takes a tool out and renames the wrapper, shown before it is made", async () => {
    await approvedWrapper()
    await call("update_wrapper", {
      wrapper: "lookup",
      tools: [
        {
          ...ECHO_TOOL,
          name: "count",
          description: "Counts things.",
          program: 'return pcp.call("things", "count", {})',
          calls: ["things/count"],
          replaces: [],
        },
      ],
    })
    const added = await newestRequest()
    await decidePermission(ctx, added.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })

    await call("update_wrapper", {
      wrapper: "lookup",
      name: "Counter",
      remove_tools: ["lookup"],
      secrets: [],
    })
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })

    expect(view!.title).toBe("Change the wrapper Lookup?")
    expect(view!.lines).toContain("New name: Counter")
    expect(
      view!.wrapper!.tools.map((tool) => [tool.name, tool.status]),
    ).toEqual([
      ["count", "same"],
      ["lookup", "removed"],
    ])
    expect(view!.wrapper!.secrets).toEqual([])

    await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    const server = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "wrapper" },
        include: { tools: true },
      }),
    )
    expect(server.name).toBe("Counter")
    expect(openTools(ctx, server.tools).map((tool) => tool.name)).toEqual([
      "count",
    ])

    // Nothing stands in for things/echo any more: it is back in search.
    const search = await call("search", { query: "says back" })
    expect(search.text).toContain("things/echo")
  })

  it("refuses a schema that is not an object's, and hints it does not know", async () => {
    const schema = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, input_schema: { type: "string" } }],
    })
    expect(schema.isError).toBe(true)
    expect(schema.text).toContain("JSON Schema for an object")

    const hidden = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, description: "Looks‮ up" }],
    })
    expect(hidden.isError).toBe(true)
    expect(hidden.text).toContain("U+202E")
  })

  it("refuses what draws nothing where the owner reads a name, and drops emoji selectors from prose", async () => {
    const secrets = [
      { secret: "Things key", tool: "things/echo", argument: "/key" },
    ]
    // A Hangul filler is a letter, so "anㅤswer" is a name of its own
    // that reads as "answer".
    const program = await call("create_wrapper", {
      name: "Lookup",
      tools: [
        {
          ...ECHO_TOOL,
          program: `const anㅤswer = 1; ${ECHO_TOOL.program}`,
        },
      ],
      secrets,
    })
    expect(program.isError).toBe(true)
    expect(program.text).toContain("U+3164")
    expect(program.text).toContain("as an escape")

    const selector = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, program: `// ✔️\n${ECHO_TOOL.program}` }],
      secrets,
    })
    expect(selector.text).toContain("U+FE0F")

    const name = await call("create_wrapper", {
      name: "Look͏up",
      tools: [ECHO_TOOL],
      secrets,
    })
    expect(name.isError).toBe(true)
    expect(name.text).toContain("U+034F")

    const argument = await call("create_wrapper", {
      name: "Lookup",
      tools: [ECHO_TOOL],
      secrets: [{ ...secrets[0], argument: "/k᠋ey" }],
    })
    expect(argument.isError).toBe(true)
    expect(argument.text).toContain("U+180B")

    const prose = await call("create_wrapper", {
      name: "Lookup ✔️",
      description: "Things, simpler ✔️",
      tools: [{ ...ECHO_TOOL, description: "Looks a word up ✔️" }],
      secrets,
    })
    expect(prose.text).toContain("Not done yet")
    const shown = JSON.stringify(
      await getPermissionView(ctx, (await newestRequest()).id, {
        publicUrl: PUBLIC_URL,
      }),
    )
    expect(shown).toContain("Lookup ✔")
    expect(shown).toContain("Looks a word up ✔")
    expect(shown).not.toContain("️")
  })

  it("refuses to change a tool it is not given, and a change that changes nothing", async () => {
    await approvedWrapper()
    const missing = await call("update_wrapper", {
      wrapper: "lookup",
      remove_tools: ["nope"],
    })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain("no tool called nope")

    const same = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [ECHO_TOOL],
    })
    expect(same.isError).toBe(true)
    expect(same.text).toContain("would not change")
  })
})

describe("levels and tiers proposed with a wrapper (tool_access)", () => {
  const COUNT_TOOL = {
    name: "how_many",
    description: "Counts the things.",
    input_schema: { type: "object", properties: {} },
    program: 'return await pcp.call("things", "count", {})',
    calls: ["things/count"],
  }

  async function levelsOf(serverId: string) {
    return (
      await db().apiTokenToolAccess.findMany({
        where: { tokenId: scope.tokenId, serverId },
      })
    )
      .map((row) => [
        openLevelName(
          ctx,
          "api_token_tool_access",
          `${scope.tokenId}:${serverId}`,
          { key: row.toolName, sealed: row.sealed },
        ),
        row.access,
      ])
      .sort()
  }

  it("shows the proposal per tool and writes on the yes only what the owner left", async () => {
    const asked = await call("create_wrapper", {
      name: "Lookup",
      tools: [ECHO_TOOL, COUNT_TOOL],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
      tool_access: [
        { access: "allowed" },
        { tools: ["lookup"], tier: "write" },
      ],
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })

    expect(view!.proposedAccess).toEqual({
      tools: [
        { name: "lookup", title: null },
        { name: "how_many", title: null },
      ],
      rules: [
        { pattern: "lookup", access: "allowed", tier: "write" },
        { pattern: "how_many", access: "allowed" },
      ],
      tokenName: "Claude",
    })
    expect(view!.lines.join("\n")).toContain(
      "the levels are for the token \"Claude\" only, a tier is every token's and every server's of the same definition",
    )

    // The owner keeps the tier, but lets only how_many run unasked.
    const result = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      secretValue: KEY,
      access: [
        { pattern: "lookup", tier: "write" },
        { pattern: "how_many", access: "allowed" },
      ],
    })

    expect(result.isError).not.toBe(true)
    const wrapper = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "wrapper" },
      }),
    )
    expect(await levelsOf(wrapper.id)).toEqual([["how_many", "allowed"]])
    expect(await toolTier(ctx, wrapper.id, "lookup")).toBe("write")
    expect(JSON.stringify(result.content)).toContain(
      "The owner set this token's level for 1 tool",
    )
  })

  it("refuses a name the wrapper will not have, and one the token has blocked", async () => {
    const unknown = await call("create_wrapper", {
      name: "Lookup",
      tools: [COUNT_TOOL],
      tool_access: [{ tools: ["lookup"], access: "allowed" }],
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toMatch(/has no tool matching "lookup"/)

    const wrapper = await approvedWrapper()
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "blocked",
    )
    const blocked = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [COUNT_TOOL],
      tool_access: [{ tools: ["lookup"], access: "allowed" }],
    })
    expect(blocked.isError).toBe(true)
    expect(blocked.text).toMatch(/has no tool matching "lookup"/)
  })

  it("takes tool_access on update_wrapper only beside a change, and never with a note", async () => {
    await approvedWrapper()

    const alone = await call("update_wrapper", {
      wrapper: "lookup",
      tool_access: [{ access: "allowed" }],
    })
    expect(alone.isError).toBe(true)
    expect(alone.text).toContain("propose_tool_access")

    const withNote = await call("update_wrapper", {
      wrapper: "lookup",
      note: "Mine.",
      tool_access: [{ access: "allowed" }],
    })
    expect(withNote.isError).toBe(true)
    expect(withNote.text).toContain("note goes in a call of its own")

    const asked = await call("update_wrapper", {
      wrapper: "lookup",
      tools: [COUNT_TOOL],
      tool_access: [{ tools: ["how_*"], access: "allowed" }],
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()
    const result = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      access: [{ pattern: "how_many", access: "allowed" }],
    })
    expect(result.isError).not.toBe(true)
    const wrapper = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "wrapper" },
      }),
    )
    expect(await levelsOf(wrapper.id)).toEqual([["how_many", "allowed"]])
  })
})

describe("the same call again through a wrapper (#115)", () => {
  const COUNT_TOOL = {
    name: "tally",
    description: "Counts the things.",
    input_schema: { type: "object", properties: {} },
    program: 'return await pcp.call("things", "count", {})',
    calls: ["things/count"],
  }

  it("holds back a wrapper's call in a run the owner's AI agent allowed (#237)", async () => {
    await setToolTier(ctx, endpointId, "count", "write")
    const wrapper = await approvedWrapper(
      COUNT_TOOL as unknown as typeof ECHO_TOOL,
      { secrets: [] },
    )
    await writeAgentConfig(ctx, {
      provider: "custom",
      url: "https://llm.example/v1",
      model: "m",
      secretId: null,
      features: { reviewRequests: defaultReviewFeature() },
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "tally",
      "agent",
    )
    const counted = () => api.requests.filter((r) => r.url === "/count")

    await call("execute_write", {
      server: "things",
      tool: "count",
      arguments: {},
    })
    expect(counted()).toHaveLength(1)

    const asked = await call("execute_write", {
      server: "lookup",
      tool: "tally",
      arguments: {},
    })
    expect(asked.text).toContain("Not done yet")
    const row = await newestRequest()

    // Only the owner's own answer is an approved run: under the agent's,
    // the duplicate guard still holds the inner call back.
    expect(
      await approveByAgent(ctx, row.id, row.argsHash, {
        publicUrl: PUBLIC_URL,
      }),
    ).toBe(true)
    expect(counted()).toHaveLength(1)
    const outcome = await call("check_permission", { id: row.id })
    expect(outcome.text).toContain("Not run again: things/count")
  })

  it("holds back a wrapper's call in a run another answer settled (#211), not in the one the owner allowed", async () => {
    await setToolTier(ctx, endpointId, "count", "write")
    await approvedWrapper(
      {
        ...COUNT_TOOL,
        input_schema: { type: "object", properties: { of: {} } },
      } as unknown as typeof ECHO_TOOL,
      { secrets: [] },
    )
    const counted = () => api.requests.filter((r) => r.url === "/count")

    await call("execute_write", {
      server: "things",
      tool: "count",
      arguments: {},
    })
    expect(counted()).toHaveLength(1)

    const asked: string[] = []

    for (const of of ["apples", "pears"]) {
      const waiting = await call("execute_write", {
        server: "lookup",
        tool: "tally",
        arguments: { of },
      })
      expect(waiting.text).toContain("Not done yet")
      asked.push((await newestRequest()).id)
    }

    await decidePermission(ctx, asked[0]!, "always", { publicUrl: PUBLIC_URL })

    // The call the owner read ran whole; the one their answer covers runs
    // as any call at Always allow does.
    expect(counted()).toHaveLength(2)
    const outcome = await call("check_permission", { id: asked[1]! })
    expect(outcome.text).toContain("Not run again: things/count")
  })

  it("holds back a wrapper's call the token made a moment ago, and makes it under a rerun", async () => {
    // things/count changes things here, so its calls are guarded.
    await setToolTier(ctx, endpointId, "count", "write")
    const wrapper = await approvedWrapper(
      COUNT_TOOL as unknown as typeof ECHO_TOOL,
      { secrets: [] },
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "tally",
      "allowed",
    )
    const counted = () => api.requests.filter((r) => r.url === "/count")

    const direct = await call("execute_write", {
      server: "things",
      tool: "count",
      arguments: {},
    })
    expect(direct.isError, direct.text).toBe(false)
    expect(counted()).toHaveLength(1)

    // The wrapper's own call of it is the same call: held back.
    const through = await call("execute_write", {
      server: "lookup",
      tool: "tally",
      arguments: {},
    })
    expect(through.isError).toBe(true)
    expect(through.text).toContain("Not run again: things/count")
    expect(through.text).toContain('code "duplicate_call"')
    expect(counted()).toHaveLength(1)

    // The wrapper's tool repeated on purpose repeats what it calls.
    const again = await call("execute_write", {
      server: "lookup",
      tool: "tally",
      arguments: {},
      rerun: true,
      reason: "Count again after the import.",
    })
    expect(again.isError, again.text).toBe(false)
    expect(counted()).toHaveLength(2)
  })

  it("hands a wrapper's program the first call's answer with kept values masked", async () => {
    const value = "tok_8f3KdPq2ZxW91mLr"
    const { id } = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: value,
      mediaType: "text/plain",
      passOnly: true,
    })
    await setToolTier(ctx, endpointId, "echo", "write")
    const first = await call("execute_write", {
      server: "things",
      tool: "echo",
      arguments: { key: "plain", q: value },
    })
    expect(first.text).toContain(`[kept: ${id}]`)
    expect(api.requests).toHaveLength(1)

    // The program says what it read itself: its answer is masked anyway.
    const wrapper = await approvedWrapper(
      {
        ...ECHO_TOOL,
        program: `
          const value = args.word + "${value.slice(8)}"
          try {
            await pcp.call("things", "echo", { key: "plain", q: value })
            return "ran again"
          } catch (error) {
            return [
              error.code,
              error.message.includes("It answered:"),
              error.message.includes(value),
              error.message.includes("[kept" + ": ${id}]"),
            ].join(" ")
          }`,
      },
      { secrets: [] },
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    const through = await call("execute_write", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: value.slice(0, 8) },
    })

    expect(through.text).toContain("duplicate_call true false true")
    expect(api.requests).toHaveLength(1)
  })
})

describe("a wrapper's tool's tier", () => {
  it("is the highest tier of the tools it calls, whatever its own hints propose", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      // Its own hints only propose: its calls decide.
      annotations: { readOnlyHint: false, destructiveHint: true },
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    const args = {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hi" },
    }

    // An API's GET only reads, so the wrapper's tool does too.
    const read = await call("execute_read", args)
    expect(read.isError, read.text).toBe(false)
    expect(await toolTier(ctx, wrapper.id, "lookup")).toBe("read")

    // Once the tool it calls is Write, so is the wrapper's: worked out
    // when asked, never stored.
    await db().mcpTool.updateMany({
      where: { id: (await toolNamed(ctx, "echo", endpointId)).id },
      data: {
        annotations: JSON.stringify({
          readOnlyHint: false,
          destructiveHint: false,
        }),
      },
    })
    const refused = await call("execute_read", args)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("run it with execute_write")
    expect(await toolTier(ctx, wrapper.id, "lookup")).toBe("write")
  })

  it("takes the owner's choice, and the bell says when its calls come to more since", async () => {
    const wrapper = await approvedWrapper(ECHO_TOOL)
    expect(await toolTierInfo(ctx, wrapper.id, "lookup")).toMatchObject({
      tier: "read",
      derived: "read",
      override: null,
    })

    await setToolTier(ctx, wrapper.id, "lookup", "read")
    expect(await tierNotices(ctx)).toEqual([])

    // The tool it calls becomes Destructive: the owner's Read is now below.
    await db().mcpTool.updateMany({
      where: { id: (await toolNamed(ctx, "echo", endpointId)).id },
      data: { annotations: null },
    })
    expect(await toolTierInfo(ctx, wrapper.id, "lookup")).toMatchObject({
      tier: "read",
      derived: "destructive",
      override: "read",
      seen: "read",
    })
    const [notice] = await tierNotices(ctx)
    expect(notice).toMatchObject({
      kind: "tiers",
      href: `/servers/${wrapper.id}#tool-lookup`,
    })
    expect(notice!.title).toContain("Read")
    expect(notice!.title).toContain("Destructive")

    // Choosing again records what the calls come to now.
    await setToolTier(ctx, wrapper.id, "lookup", "read")
    expect(await tierNotices(ctx)).toEqual([])
    // Back to the default: what its calls come to.
    await setToolTier(ctx, wrapper.id, "lookup", null)
    expect(await toolTier(ctx, wrapper.id, "lookup")).toBe("destructive")
  })
})

const SHAPE = {
  type: "object",
  properties: { got: { type: "string" } },
  required: ["got"],
  additionalProperties: false,
}

describe("a tool's output schema", () => {
  it("shows the owner the shape, outlines it for assistants and passes an answer that fits", async () => {
    await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...ECHO_TOOL, output_schema: SHAPE }],
      secrets: [
        { secret: "Things key", tool: "things/echo", argument: "/key" },
      ],
    })
    const row = await newestRequest()
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.wrapper!.tools[0]!.outputSchema).toContain('"got"')
    await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
      secretValue: KEY,
    })

    const wrapper = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "wrapper" },
      }),
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const described = await call("describe", {
      server: "lookup",
      tool: "lookup",
    })
    expect(described.text).toContain('"outputSchema": {')
    expect(described.text).toContain('"additionalProperties": false')
    expect(described.text).not.toContain('"returns"')

    const read = await call("get_wrapper", { wrapper: "lookup" })
    expect(read.text).toContain('"output_schema"')

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })
    expect(result.isError).toBe(false)
    expect(result.text).toContain("q=hello")
  })

  it("answers a value that fits as structuredContent, with its JSON as the text", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      output_schema: SHAPE,
    })
    const executor = withWrappers(defaultExecutor, {
      ctx,
      tokenId: scope.tokenId,
      publicUrl: PUBLIC_URL,
      serverIds: null,
      approved: false,
    })

    const result = await executor.callTool(
      ctx,
      wrapper,
      "lookup",
      { word: "hello" },
      { publicUrl: PUBLIC_URL, tokenId: scope.tokenId },
    )

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({
      got: expect.stringContaining("q=hello"),
    })
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(
      result.structuredContent,
    )
  })

  it("makes an answer that does not fit an error, naming where", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      output_schema: {
        type: "object",
        properties: { got: { type: "number" } },
      },
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("outputSchema does not allow")
    expect(result.text).toContain(
      '"got" is string, but the outputSchema says number.',
    )
    expect(result.text).not.toContain(KEY)
  })

  it("is an error when the program returns nothing but the tool declares an answer", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program: "await 1",
      output_schema: SHAPE,
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("returned nothing")
  })

  it("refuses a schema that is not a schema, or follows a reference", async () => {
    for (const outputSchema of [
      [],
      {},
      "object",
      { type: "object", properties: { a: { $ref: "#/$defs/a" } } },
    ]) {
      const result = await call("create_wrapper", {
        name: "Lookup",
        tools: [{ ...ECHO_TOOL, output_schema: outputSchema }],
      })

      expect(result.isError, JSON.stringify(outputSchema)).toBe(true)
    }

    const ref = await call("create_wrapper", {
      name: "Lookup",
      tools: [
        {
          ...ECHO_TOOL,
          output_schema: {
            type: "object",
            properties: { a: { $ref: "#/$defs/a" } },
          },
        },
      ],
    })
    expect(ref.text).toContain("$ref")
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(0)
  })

  it("is stored only when a tool declares one, so older definitions read as they were", async () => {
    await approvedWrapper(ECHO_TOOL, { call_levels: "token" })
    const spec = await db().wrapperSpec.findFirstOrThrow()
    const stored = JSON.parse(openWrapperSpec(ctx, spec).definition) as {
      tools: Array<Record<string, unknown>>
    } & Record<string, unknown>

    expect("outputSchema" in stored.tools[0]!).toBe(false)
    expect("callLevels" in stored).toBe(false)
  })
})

describe("whose levels a wrapper's calls follow", () => {
  it("runs on the owner's approval by default, whatever the token's levels for its calls", async () => {
    const wrapper = await approvedWrapper()
    expect(
      JSON.parse(
        openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
          .definition,
      ),
    ).toMatchObject({ callLevels: "approved" })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    // Asking and blocked for the token do not reach the wrapper's calls.
    for (const level of ["ask", "blocked"] as const) {
      await writeToolAccess(scope.ctx, scope.tokenId, endpointId, "echo", level)
      const result = await call("execute_destructive", {
        server: "lookup",
        tool: "lookup",
        arguments: { word: level },
      })

      expect(result.isError, result.text).toBe(false)
      expect(result.text).toContain(`q=${level}`)
    }

    const described = await call("describe", {
      server: "lookup",
      tool: "lookup",
    })
    expect(described.text).toContain('"access": "allowed"')
  })

  it.each(["approved", "token"] as const)(
    "meets a group's level on a call it makes, in %s mode",
    async (mode) => {
      await saveGrouping(ctx, endpointId, "echo", {
        argument: "/q",
        canonical: "return args.trim().toLowerCase()",
        label: "return args",
        calls: [],
        groups: [
          { name: "Kin", values: [{ id: "mom" }] },
          { name: "Spam", values: [{ id: "spammer" }] },
        ],
      })
      const grouping = (await readGrouping(ctx, endpointId, "echo"))!
      const kin = grouping.groups.find((g) => g.name === "Kin")!.id
      const spam = grouping.groups.find((g) => g.name === "Spam")!.id
      const lookup = async (word: string) =>
        call("execute_destructive", {
          server: "lookup",
          tool: "lookup",
          arguments: { word },
        })

      {
        const wrapper = await approvedWrapper(ECHO_TOOL, { call_levels: mode })
        await writeToolAccess(
          ctx,
          scope.tokenId,
          wrapper.id,
          "lookup",
          "allowed",
        )
        await writeToolAccess(ctx, scope.tokenId, endpointId, "echo", "ask")
        await writeGroupLevel(ctx, scope.tokenId, kin, "allowed")
        await writeGroupLevel(ctx, scope.tokenId, spam, "blocked")
        api.requests.length = 0

        // In "approved" mode the call's level is the group's, so a member of
        // the Allowed group runs unasked and anyone else asks; in "token" mode
        // the wrapper's own level is the strictest of its calls' (Ask here).
        const member = await lookup("Mom ")
        if (mode === "approved") {
          expect(member.isError, member.text).toBe(false)
          expect(api.requests).toHaveLength(1)
        } else {
          expect(member.text).toContain("Not done yet")
          expect(api.requests).toHaveLength(0)
        }

        // A member of the Blocked group is never run: refused at once in
        // "approved" mode, and in "token" mode even the owner's yes to the
        // wrapper covers an Ask, never a Block.
        const blocked = await lookup("Spammer")

        if (mode === "approved") {
          expect(blocked.isError).toBe(true)
          expect(blocked.text).toContain("blocked")
        } else {
          expect(blocked.text).toContain("Not done yet")
          const row = await newestRequest()
          const yes = await decidePermission(ctx, row.id, "allow_once", {
            publicUrl: PUBLIC_URL,
          })
          expect(JSON.stringify(yes)).toContain("blocked")
        }

        expect(api.requests).toHaveLength(mode === "approved" ? 1 : 0)

        const other = await lookup("eve")
        expect(other.text).toContain("Not done yet")
        expect(api.requests).toHaveLength(mode === "approved" ? 1 : 0)
      }
    },
  )

  it("meets a store folder's level on a call it makes (#238)", async () => {
    const store = await ensureOwnStore(ctx)
    const asked = await call("create_wrapper", {
      name: "Shelf",
      description: "Reads one file.",
      tools: [
        {
          name: "shelf",
          description: "Gets a file from PCP's own store.",
          input_schema: {
            type: "object",
            properties: { word: { type: "string" } },
            required: ["word"],
          },
          program:
            'return await pcp.call("pcp-files", "get_file", { path: args.word })',
          calls: ["pcp-files/get_file"],
        },
      ],
    })
    expect(asked.text).toContain("Not done yet")
    const yes = await decidePermission(
      ctx,
      (await newestRequest()).id,
      "allow_once",
      { publicUrl: PUBLIC_URL },
    )
    expect(yes.isError).not.toBe(true)
    const wrapper = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({ where: { kind: "wrapper" } }),
    )
    await writeToolAccess(ctx, scope.tokenId, wrapper.id, "shelf", "allowed")
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin",
      tokenId: null,
      access: "ask",
    })
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Kevin/private",
      tokenId: scope.tokenId,
      access: "blocked",
    })
    const shelf = (word: string) =>
      call("execute_read", {
        server: "shelf",
        tool: "shelf",
        arguments: { word },
      })
    const before = await db().permissionRequest.count()

    // Blocked: refused, never asked, whatever the wrapper's approval says.
    const blocked = await shelf("Kevin/private/sig.pdf")
    expect(blocked.text).toContain("does not open")
    expect(await db().permissionRequest.count()).toBe(before)

    // Ask: the run stops with the owner's request for that call, naming
    // the folder on the owner's page.
    const asking = await shelf("Kevin/notes.pdf")
    expect(asking.text).toContain("Not done yet")
    const row = await newestRequest()
    expect(row.folderCiphertext).not.toBeNull()
    expect(row.serverId).toBe(store)
  })

  it("applies the strictest group level when a grouped call's program fails", async () => {
    await saveGrouping(ctx, endpointId, "echo", {
      argument: "/q",
      canonical: 'if (args === "boom") { throw new Error("no") } return args',
      label: "return args",
      calls: [],
      groups: [{ name: "Spam", values: [{ id: "spammer" }] }],
    })
    const spam = (await readGrouping(ctx, endpointId, "echo"))!.groups[0]!.id
    await writeGroupLevel(ctx, scope.tokenId, spam, "blocked")
    const wrapper = await approvedWrapper()
    await writeToolAccess(ctx, scope.tokenId, wrapper.id, "lookup", "allowed")
    await writeToolAccess(ctx, scope.tokenId, endpointId, "echo", "allowed")
    api.requests.length = 0
    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "boom" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("blocked")
    expect(api.requests).toHaveLength(0)
  })

  it("is not changed by a grouping no group has a level for", async () => {
    await saveGrouping(ctx, endpointId, "echo", {
      argument: "/q",
      canonical: "return args",
      label: "return args",
      calls: [],
      groups: [{ name: "Kin", values: [{ id: "mom" }] }],
    })
    const wrapper = await approvedWrapper()
    await writeToolAccess(ctx, scope.tokenId, wrapper.id, "lookup", "allowed")
    await writeToolAccess(ctx, scope.tokenId, endpointId, "echo", "ask")
    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "eve" },
    })

    expect(result.isError, result.text).toBe(false)
    expect(api.requests).toHaveLength(1)
  })

  it("asks about a value of a per-value grouping on a call it makes, answered for that value alone", async () => {
    await saveGrouping(ctx, endpointId, "echo", {
      argument: "/q",
      canonical: "return args.trim().toLowerCase()",
      label: 'return "Person " + args',
      calls: [],
      perValue: true,
      groups: [],
    })
    const wrapper = await approvedWrapper()
    await writeToolAccess(ctx, scope.tokenId, wrapper.id, "lookup", "allowed")
    await writeToolAccess(ctx, scope.tokenId, endpointId, "echo", "ask")
    api.requests.length = 0
    const lookup = (word: string) =>
      call("execute_destructive", {
        server: "lookup",
        tool: "lookup",
        arguments: { word },
      })

    // No group has a level, and still the inner call asks: about its value.
    const asked = await lookup("Eve")
    expect(asked.text).toContain("Not done yet")
    expect(asked.text).not.toContain("Person")
    expect(api.requests).toHaveLength(0)
    const row = await newestRequest()
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.decisions.slice(0, 2)).toEqual([
      { value: "always_value", label: "Always allow for Person eve" },
      { value: "block_value", label: "Block Person eve" },
    ])

    await decidePermission(ctx, row.id, "always_value", {
      publicUrl: PUBLIC_URL,
      tokenId: scope.tokenId,
    })
    const grouping = (await readGrouping(ctx, endpointId, "echo"))!
    expect(
      grouping.groups.map((g) => [g.name, g.values.map((v) => v.id)]),
    ).toEqual([["Person eve", ["eve"]]])

    // That value goes through from now on; another still asks.
    api.requests.length = 0
    const again = await lookup(" EVE")
    expect(again.isError, again.text).toBe(false)
    expect(api.requests).toHaveLength(1)
    expect((await lookup("bob")).text).toContain("Not done yet")
    expect(api.requests).toHaveLength(1)
  })

  it.each(["approved", "token"] as const)(
    "meets the strictest level of a list's values on a call it makes, in %s mode (#246)",
    async (mode) => {
      await saveGrouping(ctx, endpointId, "send", {
        argument: ["/body/to", "/body/cc"],
        canonical: "return args.trim().toLowerCase()",
        label: "return args",
        calls: [],
        groups: [
          { name: "Kin", values: [{ id: "mom" }, { id: "dad" }] },
          { name: "Spam", values: [{ id: "spammer" }] },
        ],
      })
      const grouping = (await readGrouping(ctx, endpointId, "send"))!
      const kin = grouping.groups.find((g) => g.name === "Kin")!.id
      const spam = grouping.groups.find((g) => g.name === "Spam")!.id
      await writeToolAccess(ctx, scope.tokenId, endpointId, "send", "ask")
      await writeGroupLevel(ctx, scope.tokenId, kin, "allowed")
      await writeGroupLevel(ctx, scope.tokenId, spam, "blocked")
      const wrapper = await approvedWrapper(
        {
          ...ECHO_TOOL,
          name: "note",
          description: "Sends a note to the people named, comma between.",
          input_schema: {
            type: "object",
            // The echo tool's shape, which approvedWrapper is typed for.
            properties: { people: { type: "string" } } as unknown as {
              word: { type: string }
            },
            required: ["people"],
          },
          program:
            'const [to, cc] = args.people.split(";"); return await pcp.call("things", "send", { body: { to: to.split(","), cc: cc ? cc.split(",") : [] } })',
          calls: ["things/send"],
          replaces: [],
        },
        { call_levels: mode, secrets: [] },
      )
      await writeToolAccess(ctx, scope.tokenId, wrapper.id, "note", "allowed")
      api.requests.length = 0
      const note = (people: string) =>
        call("execute_destructive", {
          server: "lookup",
          tool: "note",
          arguments: { people },
        })

      // Every value allowed: in "approved" mode it runs unasked.
      const family = await note("Mom,dad; MOM")
      if (mode === "approved") {
        expect(family.isError, family.text).toBe(false)
        expect(api.requests).toHaveLength(1)
      } else {
        expect(family.text).toContain("Not done yet")
        expect(api.requests).toHaveLength(0)
      }
      const sent = api.requests.length

      // One blocked value among allowed ones, in either argument: never run.
      const blocked = await note("mom;dad,Spammer")
      if (mode === "approved") {
        expect(blocked.isError).toBe(true)
        expect(blocked.text).toContain("blocked")
      } else {
        expect(blocked.text).toContain("Not done yet")
        const row = await newestRequest()
        const yes = await decidePermission(ctx, row.id, "allow_once", {
          publicUrl: PUBLIC_URL,
        })
        expect(JSON.stringify(yes)).toContain("blocked")
      }
      expect(api.requests).toHaveLength(sent)

      // One value no group decides keeps the tool's ask for the inner call.
      const other = await note("mom,eve")
      expect(other.text).toContain("Not done yet")
      expect(api.requests).toHaveLength(sent)
    },
  )

  it("still asks about a grouped call inside a request another answer settled", async () => {
    await saveGrouping(ctx, endpointId, "echo", {
      argument: "/q",
      canonical: "return args.toLowerCase()",
      label: "return args",
      calls: [],
      groups: [{ name: "Kin", values: [{ id: "mom" }] }],
    })
    const kin = (await readGrouping(ctx, endpointId, "echo"))!.groups[0]!.id
    await writeGroupLevel(ctx, scope.tokenId, kin, "ask")
    await approvedWrapper()

    // Two waiting requests for the wrapper's tool, the same member twice.
    for (const word of ["mom", "MOM"]) {
      const asked = await call("execute_destructive", {
        server: "lookup",
        tool: "lookup",
        arguments: { word },
      })
      expect(asked.text).toContain("Not done yet")
    }
    const waiting = await db().permissionRequest.findMany({
      where: { status: "pending" },
      orderBy: { createdAt: "asc" },
    })
    expect(waiting).toHaveLength(2)
    await decidePermission(ctx, waiting[0]!.id, "always", {
      publicUrl: PUBLIC_URL,
      tokenId: scope.tokenId,
    })

    // The answered call ran on the owner's word; the settled one stopped at
    // its inner call and asked about it.
    expect(api.requests).toHaveLength(1)
    const open = await db().permissionRequest.findMany({
      where: { status: "pending" },
    })
    expect(open).toHaveLength(1)
    expect(open[0]!.id).not.toBe(waiting[1]!.id)
  })

  it("needs the token to reach the wrapper only, not the server behind it", async () => {
    const wrapper = await approvedWrapper()
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    scope = { ...scope, serverIds: [wrapper.id] }

    const listed = await call("list_tools", { server: "things" })
    expect(listed.isError).toBe(true)

    const result = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "hidden" },
    })
    expect(result.isError, result.text).toBe(false)
    expect(result.text).toContain("q=hidden")
  })

  it("still allows only the calls a tool lists, and a server that is switched on", async () => {
    const wrapper = await approvedWrapper({
      ...ECHO_TOOL,
      program: 'return await pcp.call("things", "count", {})',
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const unlisted = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "x" },
    })
    expect(unlisted.isError).toBe(true)
    expect(unlisted.text).toContain("things/count is not one of them")

    await db().mcpServer.update({
      where: { id: endpointId },
      data: { enabled: false },
    })
    const off = await call("execute_destructive", {
      server: "lookup",
      tool: "lookup",
      arguments: { word: "x" },
    })
    expect(off.isError).toBe(true)
    expect(api.requests).toHaveLength(0)
  })

  it("tells the owner which calls a token can make through it, and says so on the request", async () => {
    await call("create_wrapper", { name: "Lookup", tools: [ECHO_TOOL] })
    const view = await getPermissionView(ctx, (await newestRequest()).id, {
      publicUrl: PUBLIC_URL,
    })

    expect(view!.wrapper!.callLevels).toBe("approved")
    expect(view!.warning).toContain(
      "whatever its own levels for things/echo are",
    )
    expect(view!.lines.join("\n")).toContain("approved here")

    const token = await call("create_wrapper", {
      name: "Narrow",
      call_levels: "token",
      tools: [ECHO_TOOL],
    })
    expect(token.text).toContain("Not done yet")
    const narrow = await getPermissionView(ctx, (await newestRequest()).id, {
      publicUrl: PUBLIC_URL,
    })
    expect(narrow!.wrapper!.callLevels).toBe("token")
    expect(narrow!.warning).toBeNull()
  })

  it("keeps the mode on a change, and shows a change of it", async () => {
    await approvedWrapper(ECHO_TOOL, { call_levels: "token" })

    await call("update_wrapper", {
      wrapper: "lookup",
      description: "Changed.",
    })
    const kept = await getPermissionView(ctx, (await newestRequest()).id, {
      publicUrl: PUBLIC_URL,
    })
    expect(kept!.wrapper!.callLevels).toBe("token")

    await call("update_wrapper", { wrapper: "lookup", call_levels: "approved" })
    const changed = await getPermissionView(ctx, (await newestRequest()).id, {
      publicUrl: PUBLIC_URL,
    })
    expect(changed!.wrapper!.callLevels).toBe("approved")
    expect(changed!.lines.join("\n")).toContain(
      "now follow your approval of the wrapper",
    )
    expect(changed!.warning).toContain("things/echo")

    const read = await call("get_wrapper", { wrapper: "lookup" })
    expect(read.text).toContain('"call_levels": "token"')
  })

  it("refuses a mode that is neither", async () => {
    const result = await call("create_wrapper", {
      name: "Lookup",
      call_levels: "anything",
      tools: [ECHO_TOOL],
    })

    expect(result.isError).toBe(true)
    expect(await db().mcpServer.count({ where: { kind: "wrapper" } })).toBe(0)
  })
})

/** A browser flow's tool, as an assistant writes one after doing it once. */
const FLOW_TOOL = {
  name: "post_message",
  description: "Posts a message in a chat thread, unless it is there already.",
  input_schema: {
    type: "object",
    properties: {
      thread: { type: "string" },
      text: { type: "string" },
      next: { type: "string" },
    },
    required: ["thread", "text"],
  },
  program: `
    const opened = await pcp.step("open the thread", () =>
      pcp.call("browser", "tabs", { action: "open", url: \`https://chat.example.com/t/\${args.thread}\` }))
    const tab = opened.match(/^Tab (\\S+):/m)[1]
    await pcp.step("write it", () =>
      pcp.call("browser", "type", { tab, target: { role: "textbox", name: "Message" }, text: args.text }))
    await pcp.step("send it", () =>
      pcp.call("browser", "click", { tab, target: { role: "button", name: "Send" } }))
    if (args.next) await pcp.call("browser", "navigate", { tab, url: args.next })
    return { ok: true, url: "https://chat.example.com/t/" + args.thread }
  `,
  calls: ["browser/tabs", "browser/type", "browser/click", "browser/navigate"],
}

const READ_FLOW_TOOL = {
  name: "read_thread",
  description: "Reads a chat thread.",
  input_schema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
  program:
    'const opened = await pcp.call("browser", "tabs", { action: "open", url: "https://chat.example.com/" }); return opened',
  calls: ["browser/tabs"],
}

const PLAIN_TOOL = {
  name: "lookup",
  description: "Looks a word up.",
  input_schema: { type: "object", properties: { word: { type: "string" } } },
  program:
    'return await pcp.call("things", "echo", { key: "k", q: args.word })',
  calls: ["things/echo"],
}

/** Proposes a wrapper of these tools and has the owner agree. */
async function approved(
  tools: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
) {
  const asked = await call("create_wrapper", {
    name: "Chat",
    description: "The chat, one call at a time.",
    tools,
    ...extra,
  })
  expect(asked.text).toContain("Not done yet")
  const row = await newestRequest()
  const view = await getPermissionView(ctx, row.id, { publicUrl: PUBLIC_URL })
  const result = await decidePermission(ctx, row.id, "allow_once", {
    publicUrl: PUBLIC_URL,
  })
  expect(result.isError).not.toBe(true)

  return {
    view: view!,
    wrapper: openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "wrapper" },
      }),
    ),
  }
}

describe("a browser flow", () => {
  beforeEach(async () => {
    await createBrowserServer(ctx)
  })

  it("is a wrapper with a tool that calls the browser, told apart without being stored", async () => {
    const { view, wrapper } = await approved([FLOW_TOOL, PLAIN_TOOL])
    const definition = readDefinition(
      openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
        .definition,
    )
    const browsers = await browserServerIds(ctx)

    expect(isFlow(definition, browsers)).toBe(true)
    expect(
      definition.tools.map((tool) => [tool.name, isFlowTool(tool, browsers)]),
    ).toEqual([
      ["post_message", true],
      ["lookup", false],
    ])
    expect(isFlow(definition, new Set())).toBe(false)
    expect(Object.keys(definition)).not.toContain("flow")
    expect(await flowWrapperIds(ctx)).toEqual(new Set([wrapper.id]))

    // The owner's review says so, and lists what the program opens.
    expect(view.wrapper!.flow).toBe(true)
    expect(view.lines.join("\n")).toContain("A browser flow")
    const [flowTool, plainTool] = view.wrapper!.tools
    expect(flowTool).toMatchObject({
      flow: true,
      sites: {
        sites: ["chat.example.com"],
        fromArguments: true,
        computed: false,
      },
    })
    expect(plainTool!.flow).toBe(false)
    expect(plainTool!.sites).toBeUndefined()

    const read = await call("get_wrapper", { wrapper: "chat" })
    expect(read.text).toContain('"flow": true')
  })

  it("may type a secret with the browser's type, as its text and nowhere else", async () => {
    const { id } = await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Chat password",
      value: "hunter2-chat",
    })
    await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Chat codes",
      value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      kind: "totp",
    })
    const flow = {
      ...FLOW_TOOL,
      program: FLOW_TOOL.program.replace(
        "text: args.text",
        'text: { $secret: "Chat password" }',
      ),
    }
    const propose = (binding: Record<string, unknown>) =>
      call("create_wrapper", {
        name: "Chat",
        description: "The chat, one call at a time.",
        tools: [flow],
        secrets: [{ secret: "Chat password", ...binding }],
      })

    for (const binding of [
      { tool: "browser/click", argument: "/target" },
      { tool: "browser/type", argument: "/tab" },
      {
        tool: "browser/type",
        argument: "/text",
        template: "Bearer {{secret}}",
      },
    ]) {
      const refused = await propose(binding)
      expect(refused.isError, JSON.stringify(binding)).toBe(true)
      expect(refused.text).toContain("only as type's text")
    }

    // A one-time codes secret goes to the browser only, never to an API.
    const toApi = await call("create_wrapper", {
      name: "Lookup",
      description: "Things, simpler.",
      tools: [ECHO_TOOL],
      secrets: [
        { secret: "Chat codes", tool: "things/echo", argument: "/key" },
      ],
    })
    expect(toApi.isError).toBe(true)
    expect(toApi.text).toContain('"Chat codes" is not one PCP sends')

    await approved([flow], {
      secrets: [
        { secret: "Chat password", tool: "browser/type", argument: "/text" },
      ],
    })
    const definition = readDefinition(
      openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
        .definition,
    )
    expect(definition.secrets).toEqual([
      expect.objectContaining({
        secret: "Chat password",
        secretId: id,
        tool: "type",
        argument: "/text",
        template: "{{secret}}",
      }),
    ])
  })

  it("names a secret it types through the resolver as one the browser types", async () => {
    await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Chat password",
      value: "hunter2-chat",
    })
    const flow = {
      ...FLOW_TOOL,
      program: FLOW_TOOL.program.replace(
        "text: args.text",
        'text: { $secret: "Chat password" }',
      ),
    }
    resolvedUses()

    await approved([flow], {
      secrets: [
        { secret: "Chat password", tool: "browser/type", argument: "/text" },
      ],
    })

    expect(resolvedUses().has("typed")).toBe(true)
  })

  it("takes a secret from an assistant only as the browser's type text", async () => {
    const browser = openServer(
      ctx,
      await db().mcpServer.findFirstOrThrow({
        where: { kind: "browser" },
      }),
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      browser.id,
      "type",
      "allowed",
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      browser.id,
      "press_key",
      "allowed",
    )

    const pressed = await call("execute_destructive", {
      server: "browser",
      tool: "press_key",
      arguments: { tab: "t1", key: { $secret: "Chat password" } },
    })
    expect(pressed.isError).toBe(true)
    expect(pressed.text).toContain("not taken from you here")

    // Through to the browser, which has no such tab: nothing was refused
    // for the secret on the way.
    const typed = await call("execute_destructive", {
      server: "browser",
      tool: "type",
      arguments: { tab: "t1", ref: "e1", text: { $secret: "Chat password" } },
    })
    expect(typed.text).not.toContain("not taken from you")
    expect(typed.text).toContain("There is no tab t1")
  })

  it("is not one without a browser call", async () => {
    const { view } = await approved([PLAIN_TOOL])

    expect(view.wrapper!.flow).toBe(false)
    expect(view.lines.join("\n")).not.toContain("browser flow")
    expect(await flowWrapperIds(ctx)).toEqual(new Set())
  })

  it("asks first by default, read-only or not, and keeps every level the owner set", async () => {
    const { wrapper } = await approved([FLOW_TOOL, READ_FLOW_TOOL])
    const levels = async () =>
      (await loadGatewayServers(scope))
        .find((server) => server.id === wrapper.id)!
        .tools.map((tool) => [tool.name, tool.access])

    // Nothing the owner set: a flow that acts asks; one that only reads
    // has every tool's default, which asks too.
    expect(DEFAULT_TOOL_ACCESS).toBe("ask")
    expect(await levels()).toEqual([
      ["post_message", "ask"],
      ["read_thread", DEFAULT_TOOL_ACCESS],
    ])
    const asked = await call("execute_destructive", {
      server: "chat",
      tool: "post_message",
      arguments: { thread: "1", text: "hi" },
    })
    expect(asked.text).toContain("Not done yet")

    // What the owner set stays as they set it.
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "post_message",
      "allowed",
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "read_thread",
      "blocked",
    )
    expect(await levels()).toEqual([
      ["post_message", "allowed"],
      ["read_thread", "blocked"],
    ])
  })

  it("runs longer than other wrappers, up to ten minutes", async () => {
    const actual = await vi.importActual<typeof import("./limits")>("./limits")

    expect(actual.FLOW_RUN_TIMEOUT_MS).toBeGreaterThan(
      actual.WRAPPER_RUN_TIMEOUT_MS,
    )
    expect(actual.FLOW_RUN_TIMEOUT_MS).toBe(10 * 60_000)
    expect(wrapperRunTimeout(true)).toBe(FLOW_RUN_TIMEOUT_MS)
    expect(wrapperRunTimeout(false)).toBe(WRAPPER_RUN_TIMEOUT_MS)

    // Each run gets its own: a program that waits until it is stopped.
    timeouts.wrapper = 1_000
    timeouts.flow = 2_000
    codeExecutor = ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () =>
          resolve({
            kind: "error",
            message: String(signal.reason),
            output: "",
            dropped: 0,
          }),
        ),
      )
    const { wrapper } = await approved([FLOW_TOOL, PLAIN_TOOL])
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "post_message",
      "allowed",
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const plain = await call("execute_destructive", {
      server: "chat",
      tool: "lookup",
      arguments: { word: "x" },
    })
    expect(plain.text).toContain("took longer than 1 seconds")

    const flow = await call("execute_destructive", {
      server: "chat",
      tool: "post_message",
      arguments: { thread: "1", text: "hi" },
    })
    expect(flow.text).toContain("took longer than 2 seconds")
  })
})

describe("a wrapper's steps", () => {
  it("names the step that failed in the answer, and the step of each call", async () => {
    const { wrapper } = await approved([
      {
        ...PLAIN_TOOL,
        program: `
          await pcp.step("look it up", () => pcp.call("things", "echo", { key: "k", q: args.word }))
          await pcp.step("check the answer", async () => { throw new Error("not what was asked") })
        `,
        calls: ["things/echo"],
      },
    ])
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: "chat",
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain(
      "chat/lookup failed: Error: failed at step 'check the answer': not what was asked",
    )
    expect(api.requests).toHaveLength(1)
  })
})

describe("a wrapper called from run_code", () => {
  beforeEach(async () => {
    const { token } = await createApiToken(ctx, {
      name: "Coder",
      allowAllServers: true,
      serverIds: [],
      manageWrappers: true,
      runCode: true,
    })
    scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  })

  it("runs in a run of its own, paced, linked both ways, with one program at a time", async () => {
    vi.stubEnv("PCP_PACING", "on")
    const waits: number[] = []
    let now = 1_000_000
    setPacingClock({
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms)
        now += ms
      },
      random: () => 0,
    })
    await setPacingServer(ctx, endpointId, {
      minIntervalMs: 5_000,
      jitterMs: 0,
      burst: null,
    })
    // One program at a time, of each: a wrapper's run is not run_code's.
    await saveResourceConfig({ ...EMPTY_CONFIG, programsAtOnce: 1 })
    const { wrapper } = await approved([
      PLAIN_TOOL,
      {
        ...PLAIN_TOOL,
        name: "broken",
        description: "Breaks.",
        program: 'throw new Error("it broke")',
      },
    ])
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "broken",
      "allowed",
    )
    // Its calls only read, so its tier would be Read and a failed run would
    // not list it among the calls that change things: the owner says Write.
    await setToolTier(ctx, wrapper.id, "lookup", "write")

    const result = await call("run_destructive", {
      code: `
        const one = await pcp.call("chat", "lookup", { word: "one" })
        const two = await pcp.call("chat", "lookup", { word: "two" })
        try { await pcp.call("chat", "broken", {}) } catch (error) { console.log(error.message) }
        throw new Error(JSON.stringify([one, two]))
      `,
    })

    // Both ran, the second after the server's pause.
    expect(result.text).toContain("q=one")
    expect(result.text).toContain("q=two")
    expect(waits).toEqual([5_000])
    expect(api.requests).toHaveLength(2)

    // The outer run names each run it started, and the inner names it back.
    const outer = /Run (run_[0-9a-f]{16}): failed/.exec(result.text)![1]!
    const inner = [
      ...result.text.matchAll(/- chat\/lookup \(run (run_[0-9a-f]{16})\): ok/g),
    ].map((match) => match[1])
    expect(inner).toHaveLength(2)
    expect(inner).not.toContain(outer)
    expect(result.text).toContain("chat/broken failed: Error: it broke")
    expect(result.text).toMatch(
      new RegExp(`Run run_[0-9a-f]{16} \\(called from run ${outer}\\): failed`),
    )
  })
})

describe("the sites a flow opens", () => {
  it("reads literals and fixed starts, and says when an address comes from elsewhere", () => {
    expect(
      flowSites(
        `await pcp.call("browser", "tabs", { action: "open", url: "https://mail.example.com/inbox" })
         await pcp.call('browser', 'navigate', { tab, url: 'https://mail.example.com/compose' })
         await pcp.call("browser", "navigate", { tab, "url": \`https://shop.example.com:8443/\${args.item}\` })
         await pcp.call("other", "navigate", { url: "https://elsewhere.example.com" })
         await pcp.call("browser", "click", { url: "https://not-opened.example.com" })`,
        ["browser"],
      ),
    ).toEqual({
      sites: ["mail.example.com", "shop.example.com:8443"],
      fromArguments: false,
      computed: false,
    })

    expect(
      flowSites(
        'await pcp.call("browser", "navigate", { tab, url: args.address })',
        ["browser"],
      ),
    ).toMatchObject({ sites: [], fromArguments: true, computed: false })

    // A host that is not ended yet is not one.
    expect(
      flowSites(
        'await pcp.call("browser", "navigate", { tab, url: `https://ex${args.tld}` })',
        ["browser"],
      ),
    ).toMatchObject({ sites: [], fromArguments: true })

    for (const program of [
      'await pcp.call("browser", "navigate", { tab, url })',
      'await pcp.call("browser", "navigate", { tab, url: links[0] })',
      'await pcp.call(server, "navigate", { tab, url: "https://a.example.com" })',
      'await pcp.call("browser", "navigate", options)',
    ]) {
      expect(flowSites(program, ["browser"]).computed, program).toBe(true)
    }

    // Commas and brackets inside strings and comments do not confuse it.
    expect(
      flowSites(
        `await pcp.call("browser", /* "tabs", */ "navigate", { tab, note: "a, b)", url: "https://x.example.com/?q=(1,2)" })`,
        ["browser"],
      ).sites,
    ).toEqual(["x.example.com"])
  })
})

describe("what an assistant is told about flows", () => {
  it("tells a token with the browser and wrappers how to write one, and no other", async () => {
    await createBrowserServer(ctx)
    const servers = await loadGatewayServers(scope)
    const told = buildInstructions(servers, { manageWrappers: true })

    expect(told).toContain("Browser flows:")
    expect(told).toContain("never by ref")
    expect(told).toContain("{already: true}")
    expect(told).toContain("browser/hand_over")
    expect(buildInstructions(servers, {})).not.toContain("Browser flows:")
    expect(
      buildInstructions(
        servers.filter((server) => server.kind !== "browser"),
        { manageWrappers: true },
      ),
    ).not.toContain("Browser flows:")

    const listed = await connect()
    const { tools } = await listEveryTool(listed)
    const create = tools.find((tool) => tool.name === "create_wrapper")!
    expect(create.description).toContain("browser flow")
  })
})

describe("a wrapper whose calls no longer fit", () => {
  it("still takes a tool's old camelCase names when it is proposed, with a note", async () => {
    const { input_schema: inputSchema, ...tool } = PLAIN_TOOL
    const asked = await call("create_wrapper", {
      name: "Lookup",
      tools: [{ ...tool, inputSchema }],
    })

    expect(asked.text).toContain(
      "tools[].inputSchema was renamed to input_schema; use input_schema.",
    )
    expect(asked.text).toContain("Not done yet")
  })

  it("is refused before anything is sent, with what to change and how", async () => {
    const { wrapper } = await approved([
      {
        ...PLAIN_TOOL,
        program:
          'return await pcp.call("things", "echo", { key: "k", query: args.word })',
      },
    ])
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )

    const result = await call("execute_destructive", {
      server: wrapper.slug,
      tool: "lookup",
      arguments: { word: "hello" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain(
      '"query" is not an argument of this tool (it takes: key, q).',
    )
    expect(result.text).toContain(
      `The wrapper ${wrapper.slug}'s tool lookup needs migrating: fix it with update_wrapper (edit tool lookup's program so this call fits things/echo's inputSchema, which search with its ref gives).`,
    )
    expect(api.requests).toHaveLength(0)
  })

  it("says the arguments came from the wrapper's own, and names the handle inside an answer passed on", async () => {
    const { wrapper } = await approved([
      {
        ...PLAIN_TOOL,
        input_schema: {
          type: "object",
          properties: { file: { type: "object" } },
        },
        program:
          'return await pcp.call("things", "echo", { key: "k", q: args.file })',
      },
    ])
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      wrapper.id,
      "lookup",
      "allowed",
    )
    const kept = await keepBytes(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "get_attachment",
      bytes: Buffer.from("%PDF-1.7"),
      mediaType: "application/pdf",
      name: "plan.pdf",
    })

    const result = await call("execute_destructive", {
      server: wrapper.slug,
      tool: "lookup",
      arguments: {
        file: { name: "plan.pdf", size: 9, result: { $result: kept.id } },
      },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain(
      `The wrapper ${wrapper.slug}'s tool lookup built these arguments from its own`,
    )
    expect(result.text).toContain("/q/result")
    expect(api.requests).toHaveLength(0)
  })

  it("says in its answer how to change an old argument name of a family's tool", async () => {
    const fake = createFakeJmap({ authorize: () => true })
    const jmap = await startTestApi((request, res) => {
      const answer = fake.handle(request)
      res.statusCode = answer?.status ?? 404
      res.setHeader("content-type", answer?.type ?? "text/plain")
      res.end(answer?.body ?? "")
    })

    try {
      const { id: secretId } = await createSecret(ctx, {
        // As one the owner adds with no site (#162).
        anywhere: true,
        name: "Mail password",
        value: "mail-password-1",
      })
      const { id: mailId } = await createMailAccount(ctx, {
        protocol: "jmap",
        name: "Mail",
        url: `${jmap.origin}/jmap/session`,
        readOnly: false,
        authType: "basic",
        authUsername: "ada@example.com",
        authSecretId: secretId,
      })
      const mail = await getServer(ctx, mailId)
      await syncServerTools(ctx, mail, { publicUrl: PUBLIC_URL })
      await writeToolAccess(
        scope.ctx,
        scope.tokenId,
        mailId,
        "search_emails",
        "allowed",
      )

      const { wrapper } = await approved([
        {
          name: "with_files",
          description: "Emails with attachments.",
          input_schema: { type: "object", properties: {} },
          program: `const found = await pcp.call("${mail.slug}", "search_emails", { hasAttachment: true }); return found.total`,
          calls: [`${mail.slug}/search_emails`],
        },
      ])
      await writeToolAccess(
        scope.ctx,
        scope.tokenId,
        wrapper.id,
        "with_files",
        "allowed",
      )

      const result = await call("execute_destructive", {
        server: wrapper.slug,
        tool: "with_files",
        arguments: {},
      })

      expect(result.isError).toBe(false)
      expect(result.text).toContain(
        `The wrapper ${wrapper.slug}'s tool with_files calls ${mail.slug}/search_emails with hasAttachment, which was renamed to has_attachment (it works until the next release): fix it with update_wrapper (edit tool with_files's program: replace \`hasAttachment\` with \`has_attachment\`).`,
      )
    } finally {
      await jmap.close()
    }
  })

  it("runs a call with an argument a tool dropped, and says to leave it out", async () => {
    const store = await ensureOwnStore(ctx)
    await db().apiToken.update({
      where: { id: scope.tokenId },
      data: { shareFiles: true },
    })
    await withStorageFolder(ctx, store, { publicUrl: PUBLIC_URL }, (folder) =>
      folder.save("a.txt", Buffer.from("hello"), { overwrite: true }),
    )
    await writeToolAccess(ctx, scope.tokenId, store, "share_file", "allowed")
    const { wrapper } = await approved([
      {
        name: "hand_out",
        description: "A link to one file.",
        input_schema: { type: "object", properties: {} },
        program:
          'return await pcp.call("pcp-files", "share_file", { path: "a.txt", max_downloads: 2 })',
        calls: ["pcp-files/share_file"],
      },
    ])
    await writeToolAccess(ctx, scope.tokenId, wrapper.id, "hand_out", "allowed")

    const result = await call("execute_destructive", {
      server: wrapper.slug,
      tool: "hand_out",
      arguments: {},
    })

    expect(result.isError).toBe(false)
    expect(result.text).toContain("/api/files/")
    expect(result.text).toContain(
      `calls pcp-files/share_file with max_downloads, which was removed and does nothing (it is refused from the next release): fix it with update_wrapper (edit tool hand_out's program: leave max_downloads out).`,
    )
  })
})

describe("a browser flow's own pace", () => {
  beforeEach(async () => {
    await createBrowserServer(ctx)
  })

  const PACE = {
    actions: { min_ms: 100, max_ms: 300 },
    tools: [{ tool: "click", min_ms: 80, max_ms: 120 }],
  }

  it("is part of the definition the owner approves, shown in full, and read back by get_wrapper", async () => {
    const { view } = await approved([FLOW_TOOL], { pace: PACE })
    const definition = readDefinition(
      openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
        .definition,
    )

    expect(definition.pace).toEqual({
      actions: { minMs: 100, maxMs: 300 },
      tools: { click: { minMs: 80, maxMs: 120 } },
    })
    expect(view.lines.join("\n")).toContain(
      "Its own pace for the browser calls its tools make, in place of yours (a site you paced yourself never goes faster): before actions in a page 0.1 to 0.3 s; before click 0.08 to 0.12 s",
    )
    expect(view.warning ?? "").not.toContain("pace")
    expect(view.wrapper!.paceOutside).toBeUndefined()

    const read = JSON.parse(
      (await call("get_wrapper", { wrapper: "chat" })).text,
    )
    expect(read.pace).toEqual(PACE)
  })

  it("flags a pace outside what the owner lets assistants set, and only their yes allows it", async () => {
    await setAssistantPaceBounds(ctx, {
      browser_act: { minMs: 200, maxMs: 3_000 },
    })
    const { view } = await approved([FLOW_TOOL], { pace: PACE })

    expect(view.wrapper!.paceOutside).toEqual([
      "before actions in a page 0.1 to 0.3 s (assistants may set 0.2 to 3 s)",
      "before click 0.08 to 0.12 s (assistants may set 0.2 to 3 s for actions in a page)",
    ])
    expect(view.warning).toContain(
      "Its pace goes past what you let assistants set without asking",
    )
    // The owner said yes on that page: it is the wrapper's.
    expect(
      readDefinition(
        openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
          .definition,
      ).pace?.actions,
    ).toEqual({ minMs: 100, maxMs: 300 })
  })

  it("refuses a pace for a tool the browser does not have", async () => {
    const unknown = await call("create_wrapper", {
      name: "Chat",
      tools: [FLOW_TOOL],
      pace: { tools: [{ tool: "zoom", min_ms: 100, max_ms: 200 }] },
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain("zoom is not a browser tool")
  })

  it("holds a download's own pace to the bounds of opening a page too, as one by address opens one", async () => {
    const { view } = await approved([FLOW_TOOL], {
      pace: { tools: [{ tool: "download", min_ms: 60, max_ms: 100 }] },
    })

    expect(view.wrapper!.paceOutside).toEqual([
      "before download 0.06 to 0.1 s (assistants may set 0.15 to 10 s for opening a page)",
    ])
  })

  it("refuses a pace for a tool that is never paced, and one whose shortest wait is past its longest", async () => {
    const reading = await call("create_wrapper", {
      name: "Chat",
      tools: [FLOW_TOOL],
      pace: { tools: [{ tool: "snapshot", min_ms: 0, max_ms: 10 }] },
    })
    expect(reading.isError).toBe(true)
    expect(reading.text).toContain(
      "snapshot is not a browser tool that is paced",
    )

    const inverted = await call("create_wrapper", {
      name: "Chat",
      tools: [FLOW_TOOL],
      pace: { navigations: { min_ms: 900, max_ms: 100 } },
    })
    expect(inverted.isError).toBe(true)
    expect(inverted.text).toContain("the shortest wait comes first")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("keeps the pace on a change that leaves it out, shows a new one, and takes it out with null", async () => {
    await approved([FLOW_TOOL], { pace: PACE })
    const definition = async () =>
      readDefinition(
        openWrapperSpec(ctx, await db().wrapperSpec.findFirstOrThrow())
          .definition,
      )
    const change = async (args: Record<string, unknown>) => {
      const asked = await call("update_wrapper", { wrapper: "chat", ...args })
      expect(asked.text, asked.text).toContain("Not done yet")
      const row = await newestRequest()
      const view = await getPermissionView(ctx, row.id, {
        publicUrl: PUBLIC_URL,
      })
      await decidePermission(ctx, row.id, "allow_once", {
        publicUrl: PUBLIC_URL,
      })
      return view!
    }

    await change({ description: "The chat, quicker." })
    expect((await definition()).pace?.tools).toEqual({
      click: { minMs: 80, maxMs: 120 },
    })

    const quicker = await change({
      pace: { navigations: { min_ms: 300, max_ms: 600 } },
    })
    expect(quicker.lines.join("\n")).toContain(
      "New pace for the browser calls its tools make, in place of yours (a site you paced yourself never goes faster): before opening a page 0.3 to 0.6 s (was: before actions in a page 0.1 to 0.3 s; before click 0.08 to 0.12 s)",
    )
    expect((await definition()).pace).toEqual({
      navigations: { minMs: 300, maxMs: 600 },
    })

    const gone = await change({ pace: null })
    expect(gone.lines.join("\n")).toContain("Its own pace goes")
    expect((await definition()).pace).toBeUndefined()
  })
})

describe("the pace of a wrapper's call", () => {
  const browser = { kind: "browser" }
  const declared = {
    actions: { minMs: 100, maxMs: 300 },
    tools: { click: { minMs: 80, maxMs: 120 } },
  }
  const pace = (
    tool: string,
    args: Record<string, unknown>,
    asked?: { min_ms: number; max_ms: number },
    target: { kind: string } = browser,
    own: typeof declared | undefined = declared,
  ) =>
    callPace(target as never, tool, args, own, asked, `browser/${tool}`, "post")

  it("is the tool's own, else its kind's, else none", () => {
    expect(pace("click", {})).toEqual({ pace: { minMs: 80, maxMs: 120 } })
    expect(pace("type", {})).toEqual({ pace: { minMs: 100, maxMs: 300 } })
    expect(pace("navigate", {})).toEqual({ pace: null })
    expect(pace("type", {}, undefined, browser, {} as never)).toEqual({
      pace: null,
    })
  })

  it("takes the program's pick only within the wrapper's own", () => {
    expect(pace("type", {}, { min_ms: 150, max_ms: 200 })).toEqual({
      pace: { minMs: 150, maxMs: 200 },
    })
    expect(pace("click", {}, { min_ms: 50, max_ms: 100 })).toMatchObject({
      refused: expect.stringContaining("outside the one its wrapper declares"),
    })
    expect(pace("navigate", {}, { min_ms: 500, max_ms: 600 })).toMatchObject({
      refused: expect.stringContaining("declares no pace for browser/navigate"),
    })
    expect(
      pace("echo", {}, { min_ms: 150, max_ms: 200 }, { kind: "openapi" }),
    ).toMatchObject({
      refused: expect.stringContaining("is for the browser's calls"),
    })
  })
})
