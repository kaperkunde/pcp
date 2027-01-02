import { PROGRAM_TOOL_NAMES, PROGRAM_TOOLS } from "../program-tools"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { STORAGE_TOOL_NAMES } from "../storage/tools"
import { requestClient } from "../client-hello"
import { detectClient } from "../clients/detect"
import type { ClientProfileId } from "../clients/profiles"
import {
  buildGatewayServer,
  MEMORY_REMINDER,
  MIRRORED_LEAD,
  ownToolsOf,
  keyRules,
  STANDING_LEAD,
  TRY_PROGRAM_RULE,
  type GatewayScope,
  SESSION_HANDLE_LEAD,
} from "../gateway"
import { db } from "../db"
import { decidePermission } from "../permissions"
import { appendRequestLog } from "../request-log"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { setFetchSite } from "../web-fetch"
import { undescribedProperties, type Tool } from "./define"
import { ERROR_META_KEY } from "./outcome"
import { entryCall } from "../test-handles"

// PCP's own tools at /mcp, all of them, as a token the owner let do
// everything sees them: each on the common interface (define.ts).

vi.mock("../request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

const PUBLIC_URL = "http://localhost:3000"

/** What a client lists (#113): the entries, for a token with every option on. */
const LISTED = [
  "search",
  "execute_read",
  "execute_write",
  "execute_destructive",
  "run_read",
  "run_write",
  "run_destructive",
  "import_file",
]

/**
 * Every one of PCP's own tools behind them, which execute_<tier> runs by
 * name, for a token with every option on.
 */
const OWN_TOOLS = [
  "list_tools",
  "check_permission",
  "withdraw_request",
  "check_server",
  "connect_account",
  "get_server_limits",
  "propose_server_limits",
  "change_sign_in",
  "get_service",
  "change_service",
  "list_repositories",
  "link_repository",
  "unlink_repository",
  "sync_repository",
  "change_server",
  "remove_server",
  "clear_sites",
  "get_settings",
  "propose_settings_change",
  "create_notification",
  "wait_for_notification",
  "notify",
  "speak",
  "listen",
  "ask",
  "get_version",
  "update_pcp",
  "report_problem",
  "read_result",
  "share_result",
  "receive_file",
  "create_upload_link",
  "check_upload",
  "register_server",
  "propose_tool_access",
  "propose_tool_groups",
  "list_token_groups",
  "propose_token_group",
  "rename_token",
  "revoke_token",
  "update_endpoint",
  "get_endpoint",
  "list_secrets",
  "request_secret",
  "edit_secret",
  "rotate_secret",
  "change_secret_scope",
  "delete_secret",
  "get_wrapper",
  "list_wrappers",
  "create_wrapper",
  "update_wrapper",
  "delete_wrapper",
  "read_memory",
  "memory",
  "web_fetch",
  "web_search",
  "check_run",
  "check_call",
  "make_helper_handle",
  "read_image",
  "view_image",
  "convert_document",
  "edit_pdf",
  "generate_image",
  "describe_image",
  // PCP's own store, and the others by store (#90).
  "list_folder",
  "find_files",
  "get_file",
  "share_file",
  "publish_page",
  "list_pages",
  "save_file",
  "make_folder",
  "move",
  "delete",
]

/** A tool as a client lists it, or as PCP keeps one of its own. */
type Described = {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
}

/** One of PCP's own tools, as listTools would publish it. */
function described(tool: Tool): Described {
  const output = tool.output ? tool.outputSchema() : undefined

  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema() as Record<string, unknown>,
    ...(output ? { outputSchema: output as Record<string, unknown> } : {}),
    annotations: tool.annotations as Record<string, unknown>,
  }
}

/**
 * Proposals: nothing happens until the owner agrees, and each is new.
 * delete_secret's, remove_server's and revoke_token's are Destructive all the same.
 */
const PROPOSALS = [
  "register_server",
  "propose_tool_access",
  "propose_tool_groups",
  "propose_token_group",
  "rename_token",
  "revoke_token",
  "propose_server_limits",
  "change_sign_in",
  "change_service",
  "link_repository",
  "unlink_repository",
  "sync_repository",
  "change_server",
  "remove_server",
  "clear_sites",
  "propose_settings_change",
  "request_secret",
  "edit_secret",
  "rotate_secret",
  "change_secret_scope",
  "delete_secret",
  "create_wrapper",
  "update_wrapper",
  "delete_wrapper",
  "update_endpoint",
  "update_pcp",
  "report_problem",
]

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
/** The entries a client lists and PCP's own tools behind them. */
let everyTool: Described[]

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  vi.mocked(appendRequestLog).mockClear()

  const { token } = await createApiToken(ctx, {
    name: "Everything",
    allowAllServers: true,
    manageEndpoints: true,
    keepMemories: true,
    webFetch: true,
    runCode: true,
    manageWrappers: true,
    shareFiles: true,
    builtinTools: [...PROGRAM_TOOL_NAMES],
  })
  const scope: GatewayScope = {
    ...(await resolveApiToken(token))!,
    publicUrl: PUBLIC_URL,
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const gateway = buildGatewayServer(scope, [], {
    lookupHost: async () => ["203.0.113.7"],
  })
  await gateway.connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  everyTool = [
    ...((await client.listTools()).tools as Described[]),
    ...ownToolsOf(gateway).map(described),
  ]
})

afterEach(async () => {
  await client.close()
  await cleanup()
})

describe("PCP's own tools", () => {
  it("are listed as the entries alone, search first, the rest behind them (#113)", async () => {
    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name)).toEqual(LISTED)
    expect(everyTool.map((tool) => tool.name).sort()).toEqual(
      [...LISTED, ...OWN_TOOLS].sort(),
    )
    // Each entry says what it runs, honestly: Read only reads.
    expect(
      tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]),
    ).toEqual([
      ["search", true],
      ["execute_read", true],
      ["execute_write", false],
      ["execute_destructive", false],
      ["run_read", true],
      ["run_write", false],
      ["run_destructive", false],
      ["import_file", false],
    ])
    expect(
      tools
        .filter((tool) => tool.annotations?.destructiveHint)
        .map((tool) => tool.name),
    ).toEqual(["execute_destructive", "run_destructive"])
  })

  it("describe every argument, and take no key they do not list", async () => {
    const tools = everyTool

    for (const tool of tools) {
      const schema = tool.inputSchema as Record<string, unknown>

      expect(undescribedProperties(schema), tool.name).toEqual([])
      expect(schema.type, tool.name).toBe("object")
      expect(schema.additionalProperties, tool.name).toBe(false)
      expect(schema.$schema, tool.name).toBeUndefined()
      expect(tool.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/)
      expect(tool.title, tool.name).toBeTruthy()
    }
  })

  it("set every annotation, proposals as neither destructive nor idempotent", async () => {
    const tools = everyTool

    for (const tool of tools) {
      for (const hint of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        expect(typeof tool.annotations?.[hint], `${tool.name} ${hint}`).toBe(
          "boolean",
        )
      }
    }

    for (const name of PROPOSALS) {
      const tool = tools.find((each) => each.name === name)!

      expect(tool.annotations, name).toMatchObject({
        readOnlyHint: false,
        // Deleting a secret or a server and revoking a token are Destructive,
        // so they run only through execute_destructive, though they ask the
        // owner first (#162).
        destructiveHint: [
          "delete_secret",
          "remove_server",
          "revoke_token",
        ].includes(name),
        idempotentHint: false,
      })
    }

    expect(
      tools.find((tool) => tool.name === "withdraw_request")!.annotations,
    ).toMatchObject({ destructiveHint: false, idempotentHint: true })
  })

  it("declare an output schema where every answer is one shape, and the owner's wait in it", async () => {
    const tools = everyTool
    const structured = tools
      .filter((tool) => tool.outputSchema)
      .map((tool) => tool.name)
      .sort()

    expect(structured).toEqual(
      [
        "change_secret_scope",
        "check_permission",
        "check_server",
        "check_upload",
        "connect_account",
        "convert_document",
        "create_notification",
        "create_upload_link",
        "create_wrapper",
        "delete_secret",
        "delete_wrapper",
        "describe_image",
        "edit_secret",
        "edit_pdf",
        "generate_image",
        "get_endpoint",
        "get_server_limits",
        "get_settings",
        "get_version",
        "get_wrapper",
        "list_wrappers",
        "import_file",
        "list_pages",
        "list_secrets",
        "notify",
        "speak",
        "listen",
        "ask",
        "propose_server_limits",
        "propose_settings_change",
        "change_sign_in",
        "get_service",
        "change_service",
        "list_repositories",
        "link_repository",
        "unlink_repository",
        "sync_repository",
        "change_server",
        "remove_server",
        "clear_sites",
        "propose_tool_access",
        "propose_tool_groups",
        "list_token_groups",
        "propose_token_group",
        "rename_token",
        "revoke_token",
        "read_image",
        "receive_file",
        "register_server",
        "request_secret",
        "rotate_secret",
        "share_result",
        "update_endpoint",
        "update_pcp",
        "report_problem",
        "update_wrapper",
        "wait_for_notification",
        "web_search",
      ].sort(),
    )

    for (const tool of tools.filter((each) => each.outputSchema)) {
      expect(tool.outputSchema!.type, tool.name).toBe("object")
    }

    for (const name of PROPOSALS) {
      expect(
        JSON.stringify(tools.find((tool) => tool.name === name)!.outputSchema),
        name,
      ).toContain("needs_owner")
    }
  })

  it("say to check on the owner's next message, never to wait until they say they answered (#59)", async () => {
    const tools = everyTool

    for (const tool of tools) {
      expect(tool.description, tool.name).not.toMatch(
        /says? they (have|are)|once they have answered/,
      )
    }

    for (const name of [
      "execute_read",
      "check_permission",
      "check_server",
      "connect_account",
      "create_upload_link",
      "check_upload",
      "propose_tool_access",
      "propose_tool_groups",
      "propose_token_group",
      "rename_token",
      "revoke_token",
      "propose_server_limits",
      "propose_settings_change",
      "change_sign_in",
      "change_service",
      "link_repository",
      "unlink_repository",
      "sync_repository",
      "change_server",
      "remove_server",
      "clear_sites",
      "request_secret",
      "edit_secret",
      "rotate_secret",
      "change_secret_scope",
      "delete_secret",
      "update_endpoint",
      "create_wrapper",
      "update_wrapper",
      "delete_wrapper",
      "update_pcp",
      "report_problem",
    ]) {
      expect(
        tools.find((tool) => tool.name === name)!.description,
        name,
      ).toMatch(/next message[^.]*whatever it says/)
    }
  })

  it("let a check be kept waiting where the owner sees the link meanwhile, wherever the rule is given", () => {
    const rules = [
      everyTool.find((tool) => tool.name === "check_permission")!.description!,
      keyRules({ skills: false, memories: false }).join("\n"),
    ]

    for (const rule of rules) {
      expect(rule).toMatch(/keep (it|that check) running/)
      expect(rule).toMatch(/If you are not sure the owner sees the link/)
    }
  })

  it("lead register_server with running a container as a service, and web_fetch with fetching (#166, #168)", () => {
    const lead = (name: string) =>
      everyTool
        .find((tool) => tool.name === name)!
        .description!.split(/[.;:](?=\s|$)|\n/)[0]!

    for (const word of ["Install", "host", "Docker", "Podman", "container"]) {
      expect(lead("register_server")).toContain(word)
    }
    expect(
      everyTool.find((tool) => tool.name === "web_fetch")!.description,
    ).toContain("before you say you cannot")
  })

  it("tell an assistant to try a wrapper's whole program before it proposes it", () => {
    for (const name of ["create_wrapper", "update_wrapper"]) {
      expect(
        everyTool.find((tool) => tool.name === name)!.description,
        name,
      ).toContain(TRY_PROGRAM_RULE)
    }
  })

  it("has every tool a program may call (program-tools.ts) as one of its own, at the tier the list says", async () => {
    const { tierFromAnnotations } = await import("../tool-tiers")

    for (const entry of PROGRAM_TOOLS) {
      const tool = everyTool.find((each) => each.name === entry.name)

      expect(tool, entry.name).toBeDefined()
      expect(
        tierFromAnnotations(tool!.annotations),
        `${entry.name}'s tier`,
      ).toBe(entry.tier)
    }
  })

  it("open each description with a verb and what it acts on, in the words a deferred list shows", async () => {
    // Claude's apps show some 25 characters of a deferred tool's
    // description after the connector's name (observed 2026-11-02).
    const tools = everyTool
    const opening = (name: string) =>
      tools.find((tool) => tool.name === name)!.description!.slice(0, 25)

    for (const tool of tools) {
      const first = tool.description!.slice(0, 25)

      expect(first, tool.name).toMatch(
        /^(Check first: |(Search|List|Get|Execute|Run|Check|Connect|Withdraw|Read|Share|Receive|Request|Import|Install|Propose|Change|Fetch|Save|Edit|Convert|Find|Make|Move|Delete|Remove|View|Update|Rotate|Describe|Report|Publish|Wait|Send|Speak|Listen|Ask|Link|Unlink|Sync|Rename|Revoke) )/,
      )
      // A verb and an object, not a verb alone.
      expect(first.trim().split(/\s+/).length, tool.name).toBeGreaterThan(2)
    }

    // The words a search for the tool would use, where it can see them.
    const keywords: Record<string, RegExp> = {
      search: /^Check first: before any /,
      read_memory: /^Read the owner's memorie/,
      memory: /^Save memories/,
      execute_read: /^Execute a Read tool/,
      execute_write: /^Execute a Write tool/,
      execute_destructive: /^Execute a Destructive/,
      run_read: /code/,
      run_write: /code/,
      run_destructive: /code/,
      check_permission: /permission/,
      withdraw_request: /request/,
      check_server: /server/,
      clear_sites: /^Remove web sites/,
      connect_account: /^Connect an account/,
      get_server_limits: /^Get a server's limits/,
      propose_server_limits: /^Propose server limits/,
      change_sign_in: /^Change a server's sign-in/,
      get_service: /^Get a service's settings/,
      change_service: /^Change a service's settin/,
      list_repositories: /^List linked repositories/,
      link_repository: /^Link a GitHub repository/,
      unlink_repository: /^Unlink a GitHub repositor/,
      sync_repository: /^Sync a linked GitHub repo/,
      change_server: /^Change a server's name/,
      remove_server: /^Remove a server from PCP/,
      get_settings: /^Get PCP's settings/,
      propose_settings_change: /^Propose settings changes/,
      create_notification: /^Make a notification ID/,
      wait_for_notification: /^Wait for a notification/,
      notify: /^Send a notification to/,
      speak: /^Speak to the owner's phon/,
      listen: /^Listen for the owner's vo/,
      ask: /^Ask the owner by voice/,
      get_version: /^Get PCP's version/,
      update_pcp: /^Update PCP to the newes/,
      report_problem: /^Report a problem with PCP/,
      check_run: /run/,
      check_call: /call/,
      make_helper_handle: /^Make a helper handle/,
      read_result: /result/,
      share_result: /file/,
      receive_file: /file/,
      import_file: /^Import a file attached/,
      create_upload_link: /files/,
      check_upload: /upload/,
      register_server: /^Install a container/,
      list_secrets: /secret/,
      request_secret: /^Request a new secret/,
      edit_secret: /^Edit a secret's details/,
      rotate_secret: /^Rotate a secret's value/,
      change_secret_scope: /^Change a secret's scope/,
      delete_secret: /^Delete a secret from/,
      get_endpoint: /endpoint/,
      get_wrapper: /wrapper/,
      list_wrappers: /^List wrappers/,
      create_wrapper: /wrapper/,
      update_wrapper: /wrapper/,
      delete_wrapper: /wrapper/,
      update_endpoint: /endpoint/,
      propose_tool_access: /tool/,
      propose_tool_groups: /groups/,
      list_token_groups: /^List token groups/,
      propose_token_group: /^Propose a token group/,
      rename_token: /^Rename an access token/,
      revoke_token: /^Revoke an access token/,
      list_tools: /tool/,
      web_fetch: /web/,
      web_search: /^Search the web for pa/,
      read_image: /image/,
      view_image: /^View an image/,
      convert_document: /document/,
      edit_pdf: /PDF/,
      generate_image: /^Make an image from /,
      describe_image: /^Describe an image/,
      list_folder: /^List files in a folder/,
      find_files: /^Find files by name/,
      get_file: /^Get a file as a handle/,
      share_file: /^Share a stored file/,
      publish_page: /^Publish a web page/,
      list_pages: /^List published web pages/,
      save_file: /^Save a file to a store/,
      make_folder: /^Make a folder/,
      move: /^Move or rename/,
      delete: /^Delete a file or folder/,
    }

    expect(Object.keys(keywords).sort()).toEqual(
      [...LISTED, ...OWN_TOOLS].sort(),
    )

    for (const [name, pattern] of Object.entries(keywords)) {
      expect(opening(name), name).toMatch(pattern)
    }
  })

  it("are found first by the task their lead says, in a search's words", async () => {
    const first = async (query: string) => {
      const result = await client.callTool(
        entryCall("search", { query, kind: "pcp" }),
      )
      const text = (result.content as Array<{ text: string }>)[0]!.text

      return text
        .split("\n")
        .filter((line) => line.startsWith("pcp "))
        .map((line) => line.split(" ")[1])
    }

    expect((await first("rename secret"))[0]).toBe("edit_secret")
    expect((await first("rename a secret"))[0]).toBe("edit_secret")
    expect((await first("new password"))[0]).toBe("request_secret")
    const password = await first("store a new password")
    expect(password[0]).toBe("request_secret")
    expect(password.indexOf("request_secret")).toBeLessThan(
      password.indexOf("rotate_secret"),
    )
  })

  it("keep the run entries' and register_server's own descriptions short", async () => {
    const tools = everyTool
    const length = (name: string) =>
      tools.find((tool) => tool.name === name)!.description!.length

    for (const tier of ["read", "write", "destructive"]) {
      expect(length(`run_${tier}`)).toBeLessThan(1_500)
    }
    expect(length("register_server")).toBeLessThan(2_500)
  })

  it("keep what every conversation carries of the seven entries small, each with its own rules", async () => {
    const listed = (await client.listTools()).tools
    // import_file is listed too, for ChatGPT alone: no tier and no guide, so
    // it has a limit of its own.
    const tools = listed.filter((tool) => tool.name !== "import_file")
    const importFile = listed.filter((tool) => tool.name === "import_file")

    expect(tools).toHaveLength(7)
    // 48,800 characters before the guides moved behind search's ref.
    expect(JSON.stringify(tools).length).toBeLessThan(26_000)
    expect(importFile).toHaveLength(1)
    expect(JSON.stringify(importFile).length).toBeLessThan(2_000)

    // import_file runs no tool: it has no guide, and never asks the owner.
    for (const tool of tools.filter(
      (entry) => !["search", "import_file"].includes(entry.name),
    )) {
      const said = JSON.stringify(tool)

      // Its guide, asking the owner, and handles.
      expect(tool.description, tool.name).toContain(
        `search with ref "${tool.name}"`,
      )
      expect(tool.description, tool.name).toMatch(
        /the owner has not allowed yet .*link/,
      )
      expect(said, tool.name).toContain("$result")

      if (tool.name !== "execute_read") {
        expect(said, tool.name).toContain("duplicate_call")
      }
      if (tool.name.startsWith("run_")) {
        expect(tool.description, tool.name).toMatch(/check it before running/)
      }
    }
  })

  it("give an entry's full guide for its name as search's ref, with an app's prefix too", async () => {
    const guide = async (ref: string) => {
      const result = await client.callTool({
        name: "search",
        arguments: { ref },
      })
      expect(result.isError, ref).toBeFalsy()
      return (result.content as Array<{ text: string }>)[0]!.text
    }

    const run = await guide("run_read")
    expect(run).toContain("pcp.withTimeout")
    expect(run).toContain("requires: ")
    for (const ref of ["run_write", "pcp/run_read", "mcp__pcp__run_read"]) {
      expect(await guide(ref), ref).toBe(run)
    }

    const execute = await guide("execute_write")
    expect(execute).toMatch(/fields: [^]*decode: [^]*keep: /)
    expect(await guide("execute_read")).toBe(execute)
  })

  it("says in execute_*'s keep description that a kept part is never read out", async () => {
    for (const tier of ["read", "write", "destructive"]) {
      const tool = everyTool.find((entry) => entry.name === `execute_${tier}`)!
      const keep = (
        tool.inputSchema.properties as Record<string, { description?: string }>
      ).keep

      expect(keep?.description, tier).toMatch(/never reads such a handle out/)
      expect(keep?.description, tier).toContain("pass_only")
    }
  })

  it("take the new argument names, and the old ones for one release", async () => {
    const tools = everyTool
    const keys = (name: string) =>
      Object.keys(
        (tools.find((tool) => tool.name === name)!.inputSchema.properties ??
          {}) as Record<string, unknown>,
      )

    expect(keys("update_endpoint")).toEqual(
      expect.arrayContaining([
        "add_patches",
        "refresh_spec",
        "base_url",
        "read_only",
        "tool_descriptions",
      ]),
    )
    expect(keys("get_endpoint")).toEqual(
      expect.arrayContaining([
        "include_spec",
        "include_patches",
        "spec_pointer",
        "include_problems",
      ]),
    )
    expect(keys("update_wrapper")).toEqual(
      expect.arrayContaining(["call_levels", "remove_tools"]),
    )

    const old = await client.callTool({
      name: "execute_read",
      arguments: {
        tool: "get_endpoint",
        arguments: { endpoint: "nowhere", includeSpec: true },
      },
    })
    const content = old.content as Array<{ text: string }>

    expect(content[0]!.text).toBe(
      "includeSpec was renamed to include_spec; use include_spec.",
    )
    expect(old.isError).toBe(true)
    expect(content.at(-1)!.text).toMatch(/No API endpoint called nowhere/)
  })

  it("refuse arguments that do not fit as a tool error, logged by name only", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: { query: "mail", limit: 500, colour: "blue" },
    })
    const text = (result.content as Array<{ text: string }>)[0]!.text

    expect(result.isError).toBe(true)
    expect(result._meta?.[ERROR_META_KEY]).toEqual({
      code: "invalid_arguments",
    })
    expect(text).toContain(
      '"limit" is 500, but the inputSchema says at most 50.',
    )
    expect(text).toContain(
      '"colour" is not an argument of this tool (it takes: query, ref, server, kind, limit, schemas, session, searches).',
    )
    expect(appendRequestLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "search",
        ok: false,
        error: "The arguments did not fit the tool's input schema.",
      }),
    )
    expect(
      JSON.stringify(vi.mocked(appendRequestLog).mock.calls),
    ).not.toContain("colour")
  })

  it("keep the site out of the request log when web_fetch cannot reach it", async () => {
    const { id } = await db().apiToken.findFirstOrThrow()
    await setFetchSite(ctx, id, "127.0.0.1:9", "allowed")
    const result = await client.callTool(
      entryCall("web_fetch", { url: "http://127.0.0.1:9/page" }),
    )

    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain(
      "127.0.0.1 is, or resolves to, a private or local address",
    )
    expect(appendRequestLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "web_fetch",
        ok: false,
        error: "The tool reported an error.",
      }),
    )
    expect(
      JSON.stringify(vi.mocked(appendRequestLog).mock.calls),
    ).not.toContain("127.0.0.1")
  })

  it("answer check_permission and check_server in the shapes they declare", async () => {
    const asked = await client.callTool({
      name: "execute_write",
      arguments: {
        tool: "register_server",
        arguments: { name: "Linear", url: "https://mcp.linear.example/mcp" },
      },
    })
    const owner = asked.structuredContent as { request: string; url: string }

    expect(asked.structuredContent).toMatchObject({
      kind: "needs_owner",
      reason: "permission",
      url: expect.stringContaining(`${PUBLIC_URL}/permissions/`),
    })
    const texts = (asked.content as Array<{ text: string }>).map((p) => p.text)
    expect(texts.at(-1)!.trimEnd().split("\n").at(-1)).toBe(
      `[Add the server Linear?](${owner.url})`,
    )
    expect(asked.structuredContent).toMatchObject({
      label: "Add the server Linear?",
      // What the owner is asked, for a client that shows only this.
      message: texts.join("\n\n"),
    })

    const open = await client.callTool(entryCall("check_permission", {}))
    expect(open.structuredContent).toMatchObject({
      kind: "requests",
      requests: [{ id: owner.request, kind: "register", url: owner.url }],
    })

    await client.callTool(entryCall("withdraw_request", { id: owner.request }))
    const settled = await client.callTool(
      entryCall("check_permission", { id: owner.request }),
    )
    expect(settled.structuredContent).toEqual({
      kind: "done",
      request: owner.request,
      status: "withdrawn",
      // What the text says, so a client that shows only this loses nothing.
      result: (settled.content as Array<{ text: string }>)
        .map((part) => part.text)
        .join(""),
    })

    // Several at once: the one withdrawn is answered, an unknown id listed.
    const several = await client.callTool(
      entryCall("check_permission", {
        ids: [owner.request, "nowhere"],
        mode: "all",
      }),
    )
    expect(several.structuredContent).toMatchObject({
      kind: "statuses",
      statuses: [
        { id: owner.request, status: "withdrawn" },
        { id: "nowhere", status: "unknown" },
      ],
    })

    // One id or several, never both.
    const both = await client.callTool(
      entryCall("check_permission", {
        id: owner.request,
        ids: [owner.request],
      }),
    )
    expect(both.isError).toBe(true)
    expect(both._meta?.[ERROR_META_KEY]).toMatchObject({
      code: "invalid_arguments",
    })

    // A mode is for several ids.
    const bare = await client.callTool(
      entryCall("check_permission", { mode: "all" }),
    )
    expect(bare.isError).toBe(true)

    const unknown = await client.callTool(
      entryCall("check_server", { server: "nowhere" }),
    )
    expect(unknown.isError).toBe(true)
    expect(unknown._meta?.[ERROR_META_KEY]).toEqual({ code: "not_found" })
  })
})

describe("PCP's own tools in search (#41)", () => {
  const said = async (
    on: Client,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const result = await on.callTool({ name, arguments: args })
    return {
      isError: result.isError === true,
      text: (result.content as Array<{ text: string }>)
        .map((part) => part.text)
        .join("\n"),
    }
  }

  it("finds them by name, first, and describes them to be run through execute by name", async () => {
    const found = await said(client, "search", {
      query: "check_permission PCP",
    })
    expect(found.text.split("\n")[0]).toMatch(
      /^pcp check_permission \(.+\) \[read: execute_read\] — .+ PCP's own tool: run it with execute_read, \{"tool": "check_permission", "arguments": \{…\}\}\.$/,
    )
    expect(
      (await said(client, "search", { query: "withdraw" })).text.split("\n")[0],
    ).toMatch(/^pcp withdraw_request /)

    const onlyPcp = await said(client, "search", { query: "run", kind: "pcp" })
    expect(
      onlyPcp.text
        .split("\n")
        .filter((line) => line && !line.startsWith("search takes"))
        .every((line) => line.startsWith("pcp ")),
    ).toBe(true)

    const described = await said(client, "search", {
      ref: "check_permission",
    })
    expect(described.isError).toBe(false)
    const tool = JSON.parse(described.text)
    expect(tool).toMatchObject({
      tool: "check_permission",
      kind: "pcp",
      run_with: "execute_read",
      title: expect.any(String),
      inputSchema: { type: "object", additionalProperties: false },
      outputSchema: expect.any(Object),
    })
    expect(tool.call_handle).toBeUndefined()

    const handle = await said(client, "execute_destructive", {
      call_handle: "check_permission",
      arguments: {},
    })
    expect(handle.isError).toBe(true)
    expect(handle.text).toContain(
      'check_permission is PCP\'s own tool: pass it as tool, not call_handle ({"tool": "check_permission", "arguments": {…}} to execute_read)',
    )
  })

  it("reads a name with an app's prefix as the bare name, and says so", async () => {
    const found = await said(client, "search", {
      query: "mcp__PCP_Bazzite__check_run",
    })
    const lines = found.text.split("\n")
    expect(lines[0]).toBe(
      "\"mcp__PCP_Bazzite__\" is your app's prefix for PCP's tools, not part of the name: the tool is check_run.",
    )
    expect(lines[2]).toMatch(/^pcp check_run /)

    const described = JSON.parse(
      (
        await said(client, "search", {
          ref: "mcp__PCP_Bazzite__check_run",
        })
      ).text,
    )
    expect(described.tool).toBe("check_run")
    expect(described.note).toContain('"mcp__PCP_Bazzite__"')

    // execute takes it too, and says what it made of it.
    const ran = await said(client, "execute_read", {
      tool: "mcp__PCP_Bazzite__check_permission",
      arguments: {},
    })
    expect(ran.isError).toBe(false)
    expect(ran.text.split("\n")[0]).toContain('"mcp__PCP_Bazzite__"')
  })

  it("leaves out the tools a token does not have", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Plain",
      allowAllServers: true,
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(
      { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL },
      [],
    ).connect(serverSide)
    const plain = new Client({ name: "test", version: "1.0.0" })
    await plain.connect(clientSide)

    expect((await plain.listTools()).tools.map((tool) => tool.name)).toEqual([
      "search",
      "execute_read",
      "execute_write",
      "execute_destructive",
    ])
    const found = await said(plain, "search", { query: "check_run" })
    expect(found.text).not.toContain("pcp check_run")
    const described = await said(plain, "search", { ref: "check_run" })
    expect(described.isError).toBe(true)
    const ran = await said(plain, "execute_read", {
      tool: "check_run",
      arguments: { id: "run_x" },
    })
    expect(ran.isError).toBe(true)
    expect(ran.text).toContain("PCP has no tool of its own called check_run")
    expect(
      (await said(plain, "search", { query: "check_permission" })).text,
    ).toMatch(/^pcp check_permission /)
    await plain.close()
  })
})

describe("execute_<tier> by name, and the names kept for one release (#113)", () => {
  const said = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    return {
      isError: result.isError === true,
      code: (result._meta?.[ERROR_META_KEY] as { code?: string } | undefined)
        ?.code,
      texts: (result.content as Array<{ text: string }>).map(
        (part) => part.text,
      ),
      structured: result.structuredContent,
    }
  }

  it("runs one of PCP's own tools by name within its tier, its line in the log under its own name", async () => {
    const ran = await said("execute_read", {
      tool: "check_permission",
      arguments: {},
    })
    expect(ran.isError).toBe(false)
    expect(ran.structured).toMatchObject({ kind: "requests" })
    expect(ran.texts).toHaveLength(1)
    // pcp/<name> is the same tool.
    expect(
      (await said("execute_read", { tool: "pcp/check_permission" })).isError,
    ).toBe(false)
    expect(appendRequestLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "check_permission", ok: true }),
    )

    // Its own arguments are checked by its own schema.
    const unfit = await said("execute_read", {
      tool: "check_permission",
      arguments: { mode: "all" },
    })
    expect(unfit.isError).toBe(true)
    expect(unfit.code).toBe("invalid_arguments")
  })

  it("refuses a tool above its tier, naming the entry that runs it, before its arguments are checked", async () => {
    const above = await said("execute_read", {
      tool: "memory",
      arguments: { nonsense: true },
    })
    expect(above.isError).toBe(true)
    expect(above.code).toBe("forbidden")
    expect(above.texts.join("\n")).toBe(
      "memory is a Destructive tool, so nothing was run or asked: run it with execute_destructive, with the same tool and arguments.",
    )
    expect(
      (
        await said("execute_write", {
          tool: "memory",
          arguments: { command: "delete", path: "/memories/none.md" },
        })
      ).code,
    ).toBe("forbidden")
    expect(
      (
        await said("execute_destructive", {
          tool: "memory",
          arguments: { command: "view", path: "/memories" },
        })
      ).isError,
    ).toBe(false)
  })

  it("runs memory's reading commands below its tier through read_memory, and refuses the others as before", async () => {
    const write = (path: string) => ({
      tool: "memory",
      arguments: { command: "create", path, file_text: "Prefers oolong." },
    })
    expect(
      (await said("execute_destructive", write("/memories/tea.md"))).isError,
    ).toBe(false)

    for (const entry of ["execute_read", "execute_write"]) {
      for (const args of [
        { command: "view", path: "/memories/tea.md" },
        { command: "search", query: "oolong" },
        { command: "every" },
      ]) {
        const read = await said(entry, { tool: "memory", arguments: args })
        expect(read.isError, `${entry} ${args.command}`).toBe(false)
        expect(read.texts.join("\n")).toContain("/memories/tea.md")
      }

      const refused = await said(entry, write("/memories/other.md"))
      expect(refused.code).toBe("forbidden")
      expect(refused.texts.join("\n")).toContain(
        "run it with execute_destructive",
      )
    }

    // It is a call of the Read tool: its line in the log, its own arguments.
    expect(appendRequestLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "read_memory", ok: true }),
    )
    const mixed = await said("execute_read", {
      tool: "memory",
      arguments: { command: "view", path: "/memories", file_text: "No." },
    })
    expect(mixed.code).toBe("invalid_arguments")

    // What execute itself refuses says why, not that the tier is wrong.
    const kept = await said("execute_read", {
      tool: "memory",
      arguments: { command: "view", path: "/memories" },
      keep: ["a"],
    })
    expect(kept.code).toBe("invalid_arguments")

    const all = await said("execute_destructive", {
      tool: "memory",
      arguments: { command: "view", path: "/memories" },
    })
    expect(all.texts.join("\n")).not.toContain("other.md")
  })

  it("refuses a placeholder for a kept value in a change of its own, and lets reading calls pass (#206)", async () => {
    const written = await said("execute_destructive", {
      tool: "memory",
      arguments: {
        command: "create",
        path: "/memories/page.md",
        file_text: "The AI [kept: e6374ae0-96d2] workgroup.",
      },
    })
    expect(written.isError).toBe(true)
    expect(written.code).toBe("invalid_arguments")
    expect(written.texts.join("\n")).toContain("pcp/memory was not called")

    const view = await said("execute_destructive", {
      tool: "memory",
      arguments: { command: "view", path: "/memories" },
    })
    expect(view.isError).toBe(false)
    expect(view.texts.join("\n")).not.toContain("page.md")
  })

  it("refuses what is not one of PCP's own tools, an entry, both a handle and a tool, or neither", async () => {
    const unknown = await said("execute_destructive", { tool: "send_email" })
    expect(unknown.code).toBe("not_found")
    expect(unknown.texts.join("")).toContain(
      "PCP has no tool of its own called send_email",
    )

    for (const tool of ["search", "run_read"]) {
      const entry = await said("execute_destructive", { tool })
      expect(entry.code, tool).toBe("invalid_arguments")
      expect(entry.texts.join(""), tool).toContain(
        "is one of PCP's entry tools: call it directly",
      )
    }

    const both = await said("execute_read", {
      tool: "check_permission",
      call_handle: "ch_x",
    })
    expect(both.code).toBe("invalid_arguments")
    expect((await said("execute_read", {})).code).toBe("invalid_arguments")

    // keep is for the owner's tools alone.
    const kept = await said("execute_read", {
      tool: "check_permission",
      keep: ["kind"],
    })
    expect(kept.code).toBe("invalid_arguments")
    expect(kept.texts.join("")).toContain("With tool, execute takes only")

    const path = await said("execute_read", {
      tool: "check_permission",
      fields: ["requests..id"],
    })
    expect(path.isError).toBe(true)
    expect(path.texts.join("")).toContain("Each of fields is a path of keys")
  })

  it("cuts the answer of one of PCP's own tools to fields, without the words beside it", async () => {
    const whole = await said("execute_read", { tool: "get_version" })
    const { version, channel } = whole.structured as Record<string, unknown>
    expect(version).toEqual(expect.any(String))

    const cut = await said("execute_read", {
      tool: "get_version",
      fields: ["version", "channel"],
    })
    expect(cut.isError).toBe(false)
    expect(cut.texts).toEqual([JSON.stringify({ version, channel })])
    expect(cut.structured).toBeUndefined()

    // The keys are its outputSchema's, whatever its words are.
    const listed = await said("execute_read", {
      tool: "check_permission",
      fields: ["requests", "kind"],
    })
    expect(listed.texts).toEqual([
      JSON.stringify({ requests: [], kind: "requests" }),
    ])

    // A path it does not have is named, beside the ones it has.
    const missing = await said("execute_read", {
      tool: "get_version",
      fields: ["version", "nothing"],
      decode: ["version"],
    })
    expect(missing.texts[0]).toContain("Not in the answer: nothing.")
    expect(missing.texts.join("\n")).toContain("not base64 text")
    expect(missing.texts.at(-1)).toBe(JSON.stringify({ version }))
  })

  it("leaves an error, an ask of the owner and an answer in words as they are, whatever fields says", async () => {
    const failed = await said("execute_read", {
      tool: "get_wrapper",
      arguments: { wrapper: "none" },
      fields: ["name"],
    })
    expect(failed.code).toBe("not_found")

    const asked = await said("execute_write", {
      tool: "request_secret",
      arguments: { name: "API_KEY", purpose: "To call the API." },
      fields: ["nothing"],
    })
    expect(asked.isError).toBe(false)
    expect(asked.structured).toMatchObject({ kind: "needs_owner" })
    expect(asked.texts.join("\n")).toContain(`${PUBLIC_URL}/permissions/`)

    const words = await said("execute_destructive", {
      tool: "memory",
      arguments: { command: "view", path: "/memories" },
      fields: ["name"],
    })
    expect(words.isError).toBe(false)
    expect(words.texts[0]).toContain("fields was not applied")
    expect(words.texts.length).toBeGreaterThan(1)
  })

  it("refuses PCP's own tools and the old entries by their old names as unknown tools (retired)", async () => {
    for (const [name, args] of [
      ["check_permission", {}],
      ["describe", { ref: "check_permission" }],
      ["call_tool_read", { call_handle: "check_permission" }],
      ["run_code_read", { code: "return 1 + 1" }],
    ] as const) {
      const refused = await said(name, args).then(
        (answer) => answer,
        (error: unknown) => ({ isError: true, texts: [String(error)] }),
      )
      expect(refused.isError, name).toBe(true)
      expect(refused.texts.join(" "), name).toMatch(/not found|unknown/i)
    }

    const { tools } = await client.listTools()
    for (const name of [
      "check_permission",
      "describe",
      "call_tool_read",
      "run_code_read",
    ]) {
      expect(tools.map((tool) => tool.name)).not.toContain(name)
    }

    // Through execute_<tier> an old entry's name is not one of PCP's own.
    expect((await said("execute_read", { tool: "describe" })).code).toBe(
      "not_found",
    )
  })

  it("does not make the same Write call of PCP's own twice, unless asked to again with a reason", async () => {
    const register = {
      tool: "register_server",
      arguments: { name: "Linear", url: "https://mcp.linear.example/mcp" },
    }
    const first = await said("execute_write", register)
    expect(first.isError).toBe(false)
    expect(first.structured).toMatchObject({ kind: "needs_owner" })

    const again = await said("execute_write", register)
    expect(again.isError).toBe(true)
    expect(again.code).toBe("duplicate_call")
    expect(again.texts.join("\n")).toContain(
      "Not run again: pcp/register_server",
    )
    expect(await db().permissionRequest.count()).toBe(1)

    // rerun goes with a reason; with one, the call is made again.
    expect(
      (await said("execute_write", { ...register, rerun: true })).code,
    ).toBe("invalid_arguments")
    const meant = await said("execute_write", {
      ...register,
      rerun: true,
      reason: "The owner asked for it again.",
    })
    // It ran: register_server hands back the request still open for it.
    expect(meant.isError).toBe(false)
    expect(meant.structured).toMatchObject({ kind: "needs_owner" })

    // A tool that says a repeat does nothing more (idempotentHint) answers
    // a repeat itself.
    const id = (meant.structured as { request: string }).request
    await said("execute_write", { tool: "withdraw_request", arguments: { id } })
    const withdrawn = await said("execute_write", {
      tool: "withdraw_request",
      arguments: { id },
    })
    expect(withdrawn.code).not.toBe("duplicate_call")
    expect(withdrawn.texts.join("\n")).toContain("already withdrew")

    // Another call of the same tool with other arguments is no repeat, and
    // PCP's own answer says what it did: no note about the earlier one.
    for (const path of ["/memories/a.md", "/memories/b.md"]) {
      const saved = await said("execute_destructive", {
        tool: "memory",
        arguments: { command: "create", path, file_text: "Tea." },
      })
      expect(saved.texts).toEqual([`Saved ${path}.`])
    }

    // What only reads is never held back, whatever the tool's tier.
    const view = {
      tool: "memory",
      arguments: { command: "view", path: "/memories" },
    }
    expect((await said("execute_destructive", view)).isError).toBe(false)
    expect((await said("execute_destructive", view)).isError).toBe(false)
  })

  it("holds back no repeat of a tool that declares it is not guarded, and declares exactly the ones that were exempt", async () => {
    // The exemptions are a property of each tool (tools/guard.ts), no list
    // kept elsewhere: the stores' tools and the capabilities'.
    const { buildGatewayServer, ownToolsOf } = await import("../gateway")
    const { ownGuardOf } = await import("./guard")
    const gateway = buildGatewayServer(
      {
        ctx,
        tokenId: "",
        tokenName: "",
        serverIds: [],
        skillIds: [],
        manageEndpoints: true,
        keepMemories: true,
        webFetch: true,
        runCode: true,
        manageWrappers: true,
        shareFiles: true,
        builtinTools: [...PROGRAM_TOOL_NAMES],
        voiceDevice: false,
        voiceKeys: false,
        instructions: null,
        clientProfile: null,
        oauthClientName: null,
        clientSeen: null,
        publicUrl: "",
      },
      [],
    )
    const declared = (kind: "never" | "reads") =>
      ownToolsOf(gateway)
        .filter((tool) => {
          const guard = ownGuardOf(tool)
          return guard !== undefined && kind in guard
        })
        .map((tool) => tool.name)
        .sort()

    expect(declared("never")).toEqual(
      [
        "create_notification",
        ...STORAGE_TOOL_NAMES,
        "read_image",
        "describe_image",
        "view_image",
        "ask",
        "speak",
        "convert_document",
        "edit_pdf",
        // Its request is found again while it waits; a refusal is asked anew.
        "update_pcp",
        // Called again on purpose: it says what came of the report.
        "report_problem",
      ].sort(),
    )
    expect(declared("reads")).toEqual(["memory", "web_fetch"])

    // One call of each kind of exemption, twice with the same arguments.
    const save = {
      tool: "save_file",
      arguments: { path: "/repeat.txt", text: "Tea.", overwrite: true },
    }
    expect((await said("execute_write", save)).code).not.toBe("duplicate_call")
    expect((await said("execute_write", save)).code).not.toBe("duplicate_call")

    const convert = {
      tool: "convert_document",
      arguments: {
        file: { $result: "none" },
        from: "docx",
        to: "pdf",
      },
    }
    expect((await said("execute_write", convert)).code).not.toBe(
      "duplicate_call",
    )
    expect((await said("execute_write", convert)).code).not.toBe(
      "duplicate_call",
    )

    // web_fetch: a GET only reads, a POST changes (declared by its method).
    const get = {
      tool: "web_fetch",
      arguments: { url: "https://pages.example.com/a" },
    }
    expect((await said("execute_destructive", get)).code).not.toBe(
      "duplicate_call",
    )
    expect((await said("execute_destructive", get)).code).not.toBe(
      "duplicate_call",
    )
    const post = {
      tool: "web_fetch",
      arguments: {
        url: "https://pages.example.com/a",
        method: "POST",
        body: "x",
      },
    }
    await said("execute_destructive", post)
    expect((await said("execute_destructive", post)).code).toBe(
      "duplicate_call",
    )

    // memory: a read is never held back.
    const note = {
      tool: "memory",
      arguments: { command: "search", query: "tea" },
    }
    expect((await said("execute_destructive", note)).code).not.toBe(
      "duplicate_call",
    )
    expect((await said("execute_destructive", note)).code).not.toBe(
      "duplicate_call",
    )
  })

  it("honours the owner's window for a PCP tool at call time: exempt lets a repeat run, a time of its own still holds it back", async () => {
    const { setDuplicateCallWindow } = await import("../calls/config")
    const register = {
      tool: "register_server",
      arguments: { name: "Windows", url: "https://windows.example.com/mcp" },
    }

    await setDuplicateCallWindow(ctx, "pcp", "register_server", 5)
    await said("execute_write", register)
    expect((await said("execute_write", register)).code).toBe("duplicate_call")

    await setDuplicateCallWindow(ctx, "pcp", "register_server", "exempt")
    expect((await said("execute_write", register)).code).not.toBe(
      "duplicate_call",
    )
    expect((await said("execute_write", register)).code).not.toBe(
      "duplicate_call",
    )
  })

  it("lists every one of PCP's own tools for kind pcp with no query", async () => {
    const all = await said("search", { kind: "pcp" })
    const lines = all.texts[0]!.split("\n").filter((line) =>
      line.startsWith("pcp "),
    )
    expect(lines).toHaveLength(OWN_TOOLS.length)

    // A limit alone says nothing to search by.
    const bare = await said("search", { limit: 5 })
    expect(bare.code).toBe("invalid_arguments")
    expect(bare.texts.join("")).toContain("limit goes with query")
  })

  it("answers PCP's own tools through execute without repeating the text as structuredContent", async () => {
    // list_secrets' text is its value's JSON: once is enough.
    const secrets = await said("execute_read", { tool: "list_secrets" })
    expect(secrets.isError).toBe(false)
    expect(secrets.structured).toBeUndefined()
    expect(JSON.parse(secrets.texts.at(-1)!)).toHaveProperty("secrets")

    // check_permission says it in words, and its value holds the ids and
    // links the words do not: it stays.
    const listed = await said("execute_read", { tool: "check_permission" })
    expect(listed.structured).toMatchObject({ kind: "requests" })
  })

  it("gives the owner's standing rules for search with no arguments", async () => {
    const rules = await said("search", {})
    expect(rules.isError).toBe(false)
    expect(rules.texts).toHaveLength(1)
    const text = rules.texts[0]!
    expect(text).toContain(
      "The owner has no memories to follow in every conversation.",
    )
    expect(text).toContain(STANDING_LEAD)
    expect(text).toContain("execute_read for a Read tool")
    expect(text).toContain('{"tool": "<name>", "arguments": {…}}')

    // A query and a ref do not go together.
    expect(
      (await said("search", { query: "mail", ref: "check_permission" })).code,
    ).toBe("invalid_arguments")
  })
})

describe("once a session, for the app on the other end (#53)", () => {
  /** The token connectAs made or reused last. */
  let made: { id: string; token: string }

  /** A gateway for a new token, answered as the profile given. */
  async function connectAs(
    profile: ClientProfileId,
    {
      keepMemories = true,
      instructions = false,
      manageEndpoints = false,
      reuse,
      conversation,
      session,
    }: {
      keepMemories?: boolean
      instructions?: boolean
      manageEndpoints?: boolean
      /** A token made before, for a second session of it. */
      reuse?: { id: string; token: string }
      /** A tool call of this ChatGPT conversation, not an initialize. */
      conversation?: string
      /** A tool call that passes this session handle. */
      session?: string
    } = {},
  ): Promise<Client> {
    const { id, token } =
      reuse ??
      (await createApiToken(ctx, {
        name: profile,
        allowAllServers: true,
        keepMemories,
        manageEndpoints,
      }))
    made = { id, token }
    const resolved = (await resolveApiToken(token))!
    const scope: GatewayScope = {
      ...resolved,
      instructions: instructions ? "Answer in Dutch." : null,
      publicUrl: PUBLIC_URL,
      client: detectClient(
        { ...resolved, tokenId: id, clientProfile: profile },
        requestClient(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 0,
            ...(conversation
              ? {
                  method: "tools/call",
                  params: { _meta: { "openai/session": conversation } },
                }
              : session
                ? { method: "tools/call", params: { arguments: { session } } }
                : {
                    method: "initialize",
                    params: { clientInfo: { name: `app-${profile}` } },
                  }),
          }),
          new Headers(),
        ),
      ),
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, []).connect(serverSide)
    const connected = new Client({ name: "test", version: "1.0.0" })
    await connected.connect(clientSide)
    return connected
  }

  async function texts(
    on: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string[]> {
    return (await allTexts(on, name, args)).flatMap((text) => {
      if (!text.startsWith(SESSION_HANDLE_LEAD)) return [text]
      // A text of its own, or the standing rules' first line.
      const rest = text.split("\n").slice(1).join("\n")
      return rest ? [rest] : []
    })
  }

  /** The same with the session handle a search gives. */
  async function allTexts(
    on: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string[]> {
    const result = await on.callTool(entryCall(name, args))
    return (result.content as Array<{ text: string }>).map((part) => part.text)
  }

  it("gives a search a session handle until it passes one, but not where the client names the conversation", async () => {
    const app = await connectAs("generic", { keepMemories: false })
    const handleIn = (texts: string[]) =>
      /\bps_[a-z2-7]+/.exec(texts.join("\n"))?.[0]

    // With the standing rules, and with any other search.
    expect(handleIn(await allTexts(app, "search", {}))).toBeDefined()
    const handle = handleIn(await allTexts(app, "search", { query: "memory" }))
    expect(handle).toBeDefined()
    await app.close()

    // The request that passes it is known by it: it gets no other, beside a
    // ref and a list of searches too.
    const known = await connectAs("generic", {
      keepMemories: false,
      reuse: made,
      session: handle,
    })
    for (const args of [
      {},
      { query: "memory" },
      { ref: "check_permission" },
      { searches: [{ query: "memory" }] },
    ]) {
      const said = await allTexts(known, "search", { ...args, session: handle })
      expect(said).toHaveLength(1)
      expect(said[0]).not.toContain("ps_")
      expect(said[0]).not.toContain("do not fit")
    }
    expect(
      (
        await allTexts(known, "search", {
          ref: "check_permission",
          limit: 3,
          session: handle,
        })
      )[0],
    ).toContain("do not fit")
    // One of PCP's own tools by name takes it as well, and never sees it.
    const listed = await known.callTool({
      name: "execute_read",
      arguments: { tool: "list_token_groups", session: handle },
    })
    expect(listed.isError).not.toBe(true)
    // And makes its helper a handle of its own, which needs no other either.
    const makes = (on: Client, name: string) =>
      allTexts(on, "make_helper_handle", { name })
    const helper = /\bpsh_[a-z2-7]+_light-switches\b/.exec(
      (await makes(known, "light switches")).join("\n"),
    )?.[0]
    expect(helper).toBeDefined()
    expect((await makes(known, 'x" y')).join("\n")).toContain(
      "letters and digits",
    )
    await known.close()

    const helping = await connectAs("generic", {
      keepMemories: false,
      reuse: made,
      session: helper,
    })
    expect(
      await allTexts(helping, "search", { query: "memory", session: helper }),
    ).toHaveLength(1)
    await helping.close()

    // Without a handle PCP cannot tell whose helper it would be.
    const unknown = await connectAs("generic", { keepMemories: false })
    expect((await makes(unknown, "lamp")).join("\n")).toContain(
      "cannot tell which conversation",
    )
    await unknown.close()

    const chatgpt = await connectAs("chatgpt", { conversation: "v1/one" })
    expect((await makes(chatgpt, "lamp")).join("\n")).toContain("psh_")
    expect(
      handleIn(await allTexts(chatgpt, "search", { query: "memory" })),
    ).toBeUndefined()
    await chatgpt.close()
  })

  it("reminds search once to read the owner's rules, until search with no arguments runs", async () => {
    const generic = await connectAs("generic")
    const first = await texts(generic, "search", { query: "memory" })

    expect(first.slice(1)).toEqual([MEMORY_REMINDER])
    expect(await texts(generic, "search", { query: "memory" })).toHaveLength(1)
    expect(
      await texts(generic, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await generic.close()

    const reader = await connectAs("generic")
    await texts(reader, "search", {})
    expect(
      await texts(reader, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await reader.close()

    // A token that keeps no memories has nothing to be reminded of.
    const forgetful = await connectAs("generic", { keepMemories: false })
    expect(await texts(forgetful, "search", { query: "memory" })).toHaveLength(
      1,
    )
    await forgetful.close()
  })

  it("gives ChatGPT and Codex a JSON answer as structuredContent every time, and other apps the text alone", async () => {
    const calls = [
      ["search", { ref: "check_permission" }],
      ["execute_read", { tool: "list_secrets" }],
    ] as const

    for (const profile of ["chatgpt", "generic"] as const) {
      const app = await connectAs(profile, { manageEndpoints: true })

      for (const [name, args] of [...calls, ...calls]) {
        const result = await app.callTool({ name, arguments: { ...args } })
        const [first, ...notes] = (
          result.content as Array<{ text: string }>
        ).map((part) => part.text)

        expect(result.structuredContent, `${profile} ${name}`).toEqual(
          profile === "generic"
            ? undefined
            : {
                ...JSON.parse(first!),
                ...(notes.length > 0 ? { pcp_notes: notes } : {}),
              },
        )
      }

      await app.close()
    }
  })

  it("repeats the instructions' key rules for Claude's apps, once, and not for Claude Code", async () => {
    const app = await connectAs("claude-ai")
    const every = await texts(app, "search", {})

    expect(every).toHaveLength(1)
    expect(every[0]).toContain(STANDING_LEAD)
    expect(every[0]).toContain("call_handle")
    expect(every[0]).toContain("end your reply with every one of them")
    // The standing rules had them: search does not repeat them.
    expect(await texts(app, "search", { query: "memory" })).toHaveLength(1)
    await app.close()

    // Without the standing rules, the first search carries them (and the
    // reminder), and the next nothing.
    const other = await connectAs("claude-ai")
    const searched = await texts(other, "search", { query: "memory" })
    expect(searched).toHaveLength(3)
    expect(searched[1]).toBe(MEMORY_REMINDER)
    expect(searched[2]).toContain(MIRRORED_LEAD)
    expect(
      await texts(other, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await other.close()

    const code = await connectAs("claude-code")
    expect((await texts(code, "search", {}))[0]).not.toContain(MIRRORED_LEAD)
    expect(
      (await texts(code, "search", { query: "memory" })).join("\n"),
    ).not.toContain(MIRRORED_LEAD)
    await code.close()
  })

  it("notes the owner's answers in the next answer, once each, and lists them in check_permission (#59)", async () => {
    const app = await connectAs("generic", { keepMemories: true })
    await texts(app, "search", {})

    const asked = await app.callTool(
      entryCall("memory", {
        command: "create",
        path: "/memories/shared/coffee.md",
        file_text: "The owner drinks coffee black.",
      }),
    )
    const said = (asked.content as Array<{ text: string }>)
      .map((part) => part.text)
      .join("\n")
    expect(said).toContain(
      "On the owner's next message, whatever it says, call check_permission",
    )
    const row = await db().permissionRequest.findFirstOrThrow()

    // Not answered yet: nothing to note.
    expect(
      await texts(app, "search", { ref: "check_permission" }),
    ).toHaveLength(1)

    await decidePermission(ctx, row.id, "allow_once", { publicUrl: PUBLIC_URL })

    // The next answer of any of PCP's own tools says so, first...
    const next = await texts(app, "search", { ref: "check_permission" })
    expect(next).toHaveLength(2)
    expect(next[0]).toContain("Answered by the owner since PCP last told you")
    expect(next[0]).toContain(`- ${row.id} (memory_share, answered just now)`)
    // ...and the one after that, nothing.
    expect(
      await texts(app, "search", { ref: "check_permission" }),
    ).toHaveLength(1)

    // check_permission with no id lists it, with its outcome.
    const listed = await app.callTool(entryCall("check_permission", {}))
    const structured = listed.structuredContent as {
      requests: unknown[]
      answered: Array<{ id: string; status: string; outcome: string }>
    }
    expect(structured.requests).toEqual([])
    expect(structured.answered).toEqual([
      expect.objectContaining({ id: row.id, status: "executed" }),
    ])
    const listedText = (listed.content as Array<{ text: string }>).map(
      (part) => part.text,
    )
    expect(listedText).toHaveLength(1)
    expect(listedText[0]).toContain(
      "Answered by the owner in the last hour, newest first",
    )

    // One whose outcome check_permission gave is not noted after it.
    await app.callTool(
      entryCall("memory", {
        command: "create",
        path: "/memories/shared/tea.md",
        file_text: "The owner drinks tea after six.",
      }),
    )
    const second = await db().permissionRequest.findFirstOrThrow({
      where: { NOT: { id: row.id } },
    })
    await decidePermission(ctx, second.id, "decline", {
      publicUrl: PUBLIC_URL,
    })
    expect(
      await texts(app, "check_permission", { id: second.id }),
    ).toHaveLength(1)
    expect(
      await texts(app, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await app.close()

    // A new session of the token (an initialize) hears of answers from the
    // last hour, once.
    const later = await connectAs("generic", { reuse: made })
    const again = await texts(later, "search", {})
    expect(again).toHaveLength(2)
    expect(again[0]).toContain(row.id)
    expect(again[0]).toContain(second.id)
    expect(
      await texts(later, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await later.close()

    // Another token's session hears nothing of it.
    const other = await connectAs("generic")
    await texts(other, "search", {})
    expect(
      await texts(other, "search", { ref: "check_permission" }),
    ).toHaveLength(1)
    await other.close()
  })

  it("tells each ChatGPT conversation of a token its own rules, and only its own answers", async () => {
    const one = await connectAs("chatgpt", { conversation: "one" })
    const two = await connectAs("chatgpt", { reuse: made, conversation: "two" })

    for (const conversation of [one, two]) {
      const first = await texts(conversation, "search", { query: "memory" })
      expect(first).toHaveLength(3)
      expect(first[1]).toBe(MEMORY_REMINDER)
      expect(first[2]).toContain(MIRRORED_LEAD)
    }

    await one.callTool(
      entryCall("memory", {
        command: "create",
        path: "/memories/shared/coffee.md",
        file_text: "The owner drinks coffee black.",
      }),
    )
    const row = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(ctx, row.id, "allow_once", { publicUrl: PUBLIC_URL })

    // Another conversation connecting starts neither of them over.
    const third = await connectAs("chatgpt", { reuse: made })

    // The other one did not ask: it hears of nothing.
    expect(await texts(two, "search", { query: "memory" })).toHaveLength(1)
    const listed = (await texts(two, "execute_read", {
      tool: "check_permission",
      arguments: {},
    })) as string[]
    expect(listed.join("\n")).not.toContain(row.id)
    const byId = await texts(two, "execute_read", {
      tool: "check_permission",
      arguments: { id: row.id },
    })
    expect(byId.join("\n")).toContain("Another conversation using this access")

    const next = await texts(one, "search", { query: "memory" })
    expect(next).toHaveLength(2)
    expect(next[0]).toContain(row.id)
    expect(next[0]).not.toContain("may have asked")
    expect(await texts(one, "search", { query: "memory" })).toHaveLength(1)

    await Promise.all([one.close(), two.close(), third.close()])
  })

  it("brings the owner's instructions along where the standing rules have not", async () => {
    const app = await connectAs("claude-ai", {
      keepMemories: false,
      instructions: true,
    })
    const searched = await texts(app, "search", { query: "search" })

    expect(searched).toHaveLength(2)
    expect(searched[1]).toContain(MIRRORED_LEAD)
    expect(searched[1]).toContain("Answer in Dutch.")
    await app.close()
  })
})
