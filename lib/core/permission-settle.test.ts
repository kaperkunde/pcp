import { randomUUID } from "node:crypto"

import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  endAllowance,
  listTokenAllowances,
  type TokenAllowance,
} from "./allowances"
import { createApiToken, resolveApiToken } from "./api-tokens"
import { writeScriptAccess } from "./browser-scripts"
import { createBrowserServer } from "./browser/server"
import { OwnerNeeded } from "./browser/types"
import { requestClient } from "./client-hello"
import { detectClient } from "./clients/detect"
import { makeHelperHandle, makeSessionHandle } from "./clients/session-handle"
import { askerOfClient } from "./clients/askers"
import { SESSION_ALLOW_MINUTES } from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { prepareFetch } from "./fetch/request"
import {
  loadGatewayServers,
  type GatewayScope,
  type GatewayServer,
} from "./gateway-servers"
import {
  checkPermission,
  decidePermission,
  getPermissionView,
  settledNote,
  withdrawPermission,
  withPermission,
  type PermissionExecutor,
  type SettledWith,
  ownRequests,
} from "./permissions"
import { createSecret } from "./secrets"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { writeToolAccess } from "./tool-access"
import { setupVault } from "./vault"
import { writeSiteAccess } from "./web-fetch"

// An answer that leaves a standing rule ("Always allow", "Allow for")
// settles the token's other waiting requests it covers, as if each had been
// allowed once (#211), against a scratch database with the upstream, the
// browser and web fetch stubbed to count what ran.

// No browser runs here: giving a tab back is only counted.
vi.mock("./browser/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser/call")>()),
  finishHandover: vi.fn(async () => true),
}))

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let serverId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: serverId } = await createServer(ctx, {
    name: "GitHub",
    url: "https://github.example.com/mcp",
    authType: "none",
  }))

  for (const name of ["create_ref", "delete_ref"]) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: name,
        plainDescription: `${name} does one thing.`,
        plainInputSchema: JSON.stringify({ type: "object" }),
        annotations: JSON.stringify({ destructiveHint: false }),
      },
    })
  }
})

afterEach(async () => {
  await cleanup()
})

async function token(
  name: string,
  options: { webFetch?: boolean } = {},
): Promise<GatewayScope> {
  const { token: secret } = await createApiToken(ctx, {
    name,
    allowAllServers: true,
    ...options,
  })

  return { ...(await resolveApiToken(secret))!, publicUrl: PUBLIC_URL }
}

async function github(scope: GatewayScope): Promise<GatewayServer> {
  return (await loadGatewayServers(scope)).find(
    (server) => server.id === serverId,
  )!
}

function stub() {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const executor: PermissionExecutor = {
    callTool: async (_ctx, _server, tool, args) => {
      calls.push({ tool, args })
      return { content: [{ type: "text", text: `ran ${tool}` }] }
    },
    syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
  }

  return { calls, executor }
}

/** Asks the owner about one call; the request's id. */
async function ask(
  scope: GatewayScope,
  tool: string,
  args: Record<string, unknown>,
  extra: { restoreKept?: boolean } = {},
): Promise<string> {
  const server = await github(scope)
  const asked = await withPermission(scope, {
    kind: "call",
    server,
    tool: { name: tool },
    args,
    ...extra,
  })

  return idIn(asked)
}

function idIn(asked: CallToolResult): string {
  const found = /\/permissions\/([\w-]+)/.exec(textOf(asked))

  if (!found) {
    throw new Error(`no request in: ${textOf(asked)}`)
  }

  return found[1]!
}

function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

async function statusOf(id: string): Promise<string> {
  return (await db().permissionRequest.findUniqueOrThrow({ where: { id } }))
    .status
}

function answer(
  id: string,
  decision: "always" | "allow_for" | "allow_session" | "allow_once",
  executor: PermissionExecutor,
  settled?: SettledWith,
) {
  return decidePermission(
    ctx,
    id,
    decision,
    {
      publicUrl: PUBLIC_URL,
      ...(decision === "allow_for" ? { minutes: 15 } : {}),
      ...(settled ? { settled } : {}),
    },
    executor,
  )
}

describe("an answer that leaves a standing rule for a tool", () => {
  it("Always allow runs each of four waiting calls of the tool once", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const ids = []

    for (const ref of ["a", "b", "c", "d"]) {
      ids.push(await ask(claude, "create_ref", { ref }))
    }

    const settled: SettledWith = { requests: [], left: 0 }
    await answer(ids[0]!, "always", executor, settled)

    expect(calls.map((call) => call.args.ref).sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
    ])
    expect(settled).toEqual({
      requests: ids.slice(1).map((id) => ({
        id,
        what: "github/create_ref",
        tokenName: "Claude",
      })),
      left: 0,
    })

    for (const id of ids) {
      expect(await statusOf(id)).toBe("executed")
    }

    // Each says which answer let it run, and check_permission tells it as
    // any answered request.
    const told = textOf(await checkPermission(claude, ids[1]!))
    expect(told).toContain(settledNote(ids[0]!))
    expect(told).toContain("ran create_ref")
    expect(textOf(await checkPermission(claude, ids[0]!))).not.toContain(
      settledNote(ids[0]!),
    )

    // Answered again, nothing runs twice.
    await answer(ids[2]!, "allow_once", executor)
    expect(calls).toHaveLength(4)
  })

  it("Allow for settles the waiting calls it covers", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const second = await ask(claude, "create_ref", { ref: "b" })

    await answer(first, "allow_for", executor)

    expect(calls).toHaveLength(2)
    expect(await statusOf(second)).toBe("executed")
  })

  it("Allow once settles nothing else", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const second = await ask(claude, "create_ref", { ref: "b" })

    await answer(first, "allow_once", executor)

    expect(calls).toHaveLength(1)
    expect(await statusOf(second)).toBe("pending")
  })

  it("covers only the token that asked: its own level is not another token's", async () => {
    const claude = await token("Claude")
    const other = await token("Other")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const others = await ask(other, "create_ref", { ref: "b" })

    await answer(first, "always", executor)

    expect(calls).toHaveLength(1)
    expect(await statusOf(others)).toBe("pending")
  })

  it("reads the levels for all tokens too, as the gateway does", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const deletion = await ask(claude, "delete_ref", { ref: "old" })
    // The owner lets every token delete refs while the request waits.
    await db().vaultToolAccess.create({
      data: {
        vaultId: ctx.vaultId,
        serverId,
        toolName: "delete_ref",
        access: "allowed",
      },
    })

    await answer(first, "always", executor)

    expect(calls.map((call) => call.tool).sort()).toEqual([
      "create_ref",
      "delete_ref",
    ])
    expect(await statusOf(deletion)).toBe("executed")
  })

  it("leaves another tool, and one blocked since, waiting", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const deletion = await ask(claude, "delete_ref", { ref: "old" })
    // A token's own ask over all tokens' allowed: still asks.
    await db().vaultToolAccess.create({
      data: {
        vaultId: ctx.vaultId,
        serverId,
        toolName: "delete_ref",
        access: "allowed",
      },
    })
    await writeToolAccess(ctx, claude.tokenId, serverId, "delete_ref", "ask")

    await answer(first, "always", executor)
    expect(await statusOf(deletion)).toBe("pending")

    await writeToolAccess(
      ctx,
      claude.tokenId,
      serverId,
      "delete_ref",
      "blocked",
    )
    const second = await ask(claude, "create_ref", { ref: "b" })
    await answer(second, "always", executor)

    expect(await statusOf(deletion)).toBe("pending")
    expect(calls.map((call) => call.tool)).toEqual(["create_ref", "create_ref"])
  })

  it("runs what it claimed though a later request cannot be checked", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const second = await ask(claude, "create_ref", { ref: "b" })
    const broken = await ask(claude, "create_ref", { ref: "c" })
    await db().permissionRequest.update({
      where: { id: broken },
      data: { argsCiphertext: new Uint8Array([1, 2, 3]) },
    })
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    await answer(first, "always", executor)
    logged.mockRestore()

    expect(calls.map((call) => call.args.ref)).toEqual(["a", "b"])
    expect(await statusOf(second)).toBe("executed")
    expect(await statusOf(broken)).toBe("pending")
  })

  it("never settles a call that puts kept values back, or a hand-over", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const browser = await createBrowserServer(ctx)
    const first = await ask(claude, "create_ref", { ref: "a" })
    const restoring = await ask(
      claude,
      "create_ref",
      { ref: "[kept: r1]" },
      { restoreKept: true },
    )
    const handover = idIn(
      await withPermission(claude, {
        kind: "browser_handover",
        input: {
          serverId: browser.id,
          tabId: "t1",
          message: "Please sign in.",
          url: "https://shop.example/login",
          title: "Sign in",
        },
      }),
    )

    await answer(first, "always", executor)

    expect(calls).toHaveLength(1)
    expect(await statusOf(restoring)).toBe("pending")
    expect(await statusOf(handover)).toBe("pending")
  })

  it("runs no request that expired or was withdrawn", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const expired = await ask(claude, "create_ref", { ref: "b" })
    const withdrawn = await ask(claude, "create_ref", { ref: "c" })
    await db().permissionRequest.update({
      where: { id: expired },
      data: { expiresAt: new Date(Date.now() - 1000) },
    })
    await withdrawPermission(claude, withdrawn)

    await answer(first, "always", executor)

    expect(calls.map((call) => call.args.ref)).toEqual(["a"])
    expect(await statusOf(expired)).toBe("pending")
    expect(await statusOf(withdrawn)).not.toBe("executed")
  })

  it("runs a request once when the owner allows it at the same moment", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const second = await ask(claude, "create_ref", { ref: "b" })

    await Promise.all([
      answer(first, "always", executor),
      answer(second, "allow_once", executor),
      answer(second, "allow_once", executor),
    ])

    expect(calls.map((call) => call.args.ref).sort()).toEqual(["a", "b"])
    expect(await statusOf(second)).toBe("executed")
  })

  it("settles at most 20 and counts the rest it covers as still waiting", async () => {
    const claude = await token("Claude")
    const { calls, executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "first" })

    for (let index = 0; index < 22; index += 1) {
      await ask(claude, "create_ref", { ref: `r${index}` })
    }

    const settled: SettledWith = { requests: [], left: 0 }
    await answer(first, "always", executor, settled)

    expect(settled.requests).toHaveLength(20)
    expect(settled.left).toBe(2)
    expect(calls).toHaveLength(21)
    expect(
      await db().permissionRequest.count({ where: { status: "pending" } }),
    ).toBe(2)
  })
})

describe("an answer that leaves a standing rule for a site", () => {
  it("a site allowed always settles the token's waiting pages and web requests there", async () => {
    const claude = await token("Claude", { webFetch: true })
    const browser = await createBrowserServer(ctx)
    const opened: string[] = []
    const fetched: string[] = []
    const executor: PermissionExecutor = {
      ...stub().executor,
      browse: async (_scope, { url }) => {
        opened.push(url)
        return { content: [{ type: "text", text: "opened" }] }
      },
      fetchWeb: async (args) => {
        fetched.push(args.url)
        return {
          result: { content: [{ type: "text", text: "ok" }] },
          challenged: false,
        }
      },
    }
    const browse = (url: string) =>
      withPermission(claude, {
        kind: "browse",
        input: { serverId: browser.id, tabId: null, url, toolName: "navigate" },
      }).then(idIn)
    const first = await browse("https://shop.example/")
    const page = await browse("https://shop.example/cart")
    const elsewhere = await browse("https://other.example/")
    const request = idIn(
      await withPermission(claude, {
        kind: "fetch",
        input: prepareFetch({ url: "https://shop.example/api/items" }),
      }),
    )

    const settled: SettledWith = { requests: [], left: 0 }
    await answer(first, "always", executor, settled)

    expect(opened).toEqual([
      "https://shop.example/",
      "https://shop.example/cart",
    ])
    expect(fetched).toEqual(["https://shop.example/api/items"])
    expect(await statusOf(page)).toBe("executed")
    expect(await statusOf(request)).toBe("executed")
    expect(await statusOf(elsewhere)).toBe("pending")
    expect(settled.requests.map((entry) => entry.what)).toEqual([
      "shop.example",
      "shop.example",
    ])
  })

  it("a page call always allowed settles the token's other ones, each site still asked about", async () => {
    const claude = await token("Claude")
    const browser = await createBrowserServer(ctx)
    await writeToolAccess(ctx, claude.tokenId, browser.id, "navigate", "ask")
    const opened: string[] = []
    const executor: PermissionExecutor = {
      ...stub().executor,
      // As the browser does for a site the token has no line for.
      callTool: async (_ctx, _server, _tool, args) => {
        throw new OwnerNeeded({
          kind: "browse",
          input: {
            serverId: browser.id,
            tabId: null,
            url: args.url as string,
            toolName: "navigate",
          },
        })
      },
      browse: async (_scope, { url }) => {
        opened.push(url)
        return { content: [{ type: "text", text: "opened" }] }
      },
    }
    const server = (await loadGatewayServers(claude)).find(
      (entry) => entry.id === browser.id,
    )!
    const navigate = (url: string) =>
      withPermission(claude, {
        kind: "call",
        server,
        tool: { name: "navigate" },
        args: { url },
      }).then(idIn)
    const first = await navigate("https://shop.example/")
    const second = await navigate("https://other.example/")

    await answer(first, "always", executor)

    // The owner read the first call's address, not the second's.
    expect(opened).toEqual(["https://shop.example/"])
    expect(await statusOf(second)).toBe("executed")
    const waiting = await db().permissionRequest.findMany({
      where: { status: "pending" },
    })
    expect(waiting.map((row) => row.kind)).toEqual(["browse"])
    const told = textOf(await checkPermission(claude, second))
    expect(told).toContain("Not done yet")
    expect(told).toContain(`/permissions/${waiting[0]!.id}`)

    // Their answer about that site opens it.
    await answer(waiting[0]!.id, "allow_once", executor)
    expect(opened).toEqual(["https://shop.example/", "https://other.example/"])
  })

  it("scripts allowed at a site settle the scripts waiting there, not one that reaches further", async () => {
    const claude = await token("Claude")
    const browser = await createBrowserServer(ctx)
    const { calls, executor } = stub()
    const script = (source: string, reach?: string[]) =>
      withPermission(claude, {
        kind: "script_use",
        input: {
          serverId: browser.id,
          tabId: "t1",
          site: "shop.example",
          url: "https://shop.example/",
          title: "Shop",
          script: source,
          ...(reach ? { reach } : {}),
        },
      }).then(idIn)
    const first = await script("document.title")
    const second = await script("location.href")
    const further = await script("fetch('https://api.other.example')", [
      "api.other.example",
    ])

    await answer(first, "always", executor)

    expect(calls.map((call) => call.args.script)).toEqual([
      "document.title",
      "location.href",
    ])
    expect(await statusOf(second)).toBe("executed")
    expect(await statusOf(further)).toBe("pending")
  })

  it("a secret always allowed at a site settles its waiting uses there, not at another site", async () => {
    const claude = await token("Claude")
    const browser = await createBrowserServer(ctx)
    await createSecret(ctx, {
      name: "Shop password",
      value: "hunter2-very-secret",
      anywhere: true,
    })
    const { calls, executor } = stub()
    const use = (origin: string, ref: string) =>
      withPermission(claude, {
        kind: "secret_use",
        input: {
          serverId: browser.id,
          tabId: "t1",
          secretName: "Shop password",
          origin,
          url: `${origin}/login`,
          title: "Sign in",
          field: ref,
          call: { tab: "t1", ref },
        },
      }).then(idIn)
    const first = await use("https://shop.example", "e1")
    const again = await use("https://shop.example", "e2")
    const elsewhere = await use("https://other.example", "e3")

    await answer(first, "always", executor)

    expect(calls.map((call) => call.args.ref)).toEqual(["e1", "e2"])
    expect(await statusOf(again)).toBe("executed")
    expect(await statusOf(elsewhere)).toBe("pending")
    // The standing allowance stays: a settled use takes none away.
    expect(
      await db().apiTokenSecretAllowance.count({
        where: { tokenId: claude.tokenId, until: null },
      }),
    ).toBe(1)
  })

  it("leaves a site's request waiting where the site still asks", async () => {
    const claude = await token("Claude", { webFetch: true })
    const { executor } = stub()
    const first = await ask(claude, "create_ref", { ref: "a" })
    const request = idIn(
      await withPermission(claude, {
        kind: "fetch",
        input: prepareFetch({ url: "https://shop.example/" }),
      }),
    )
    await writeSiteAccess(ctx, claude.tokenId, "other.example", "allowed")
    await writeScriptAccess(ctx, claude.tokenId, "other.example", "allowed")

    await answer(first, "always", executor)

    expect(await statusOf(request)).toBe("pending")
  })
})

describe("Allow for this session", () => {
  /** The token as a session with this handle calls it. */
  const as = (scope: GatewayScope, handle: string): GatewayScope => ({
    ...scope,
    client: detectClient(
      { ...scope, clientProfile: null },
      requestClient(
        JSON.stringify({
          method: "tools/call",
          params: { arguments: { session: handle } },
        }),
        // The same connection for every session: chats may share one.
        new Headers({ "mcp-session-id": "shared" }),
      ),
    ),
  })
  const levelFor = async (scope: GatewayScope, tool: string, now?: Date) =>
    (await loadGatewayServers(scope, now))
      .find((server) => server.id === serverId)!
      .tools.find((entry) => entry.name === tool)!.access
  const offered = async (id: string) =>
    (await getPermissionView(ctx, id, {
      publicUrl: PUBLIC_URL,
    }))!.decisions.map((decision) => decision.value)

  it("covers the session that asked alone, for the tool, until it runs out or ends", async () => {
    const token_ = await token("Claude")
    const one = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const two = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const { calls, executor } = stub()
    const first = await ask(one, "create_ref", { ref: "a" })
    const mine = await ask(one, "create_ref", { ref: "b" })
    const theirs = await ask(two, "create_ref", { ref: "c" })

    expect(await offered(first)).toContain("allow_session")
    await answer(first, "allow_session", executor)

    // It ran, and so did what the same session waited for; not the other's.
    expect(calls.map((call) => call.args.ref)).toEqual(["a", "b"])
    expect(await statusOf(mine)).toBe("executed")
    expect(await statusOf(theirs)).toBe("pending")

    expect(await levelFor(one, "create_ref")).toBe("allowed")
    expect(await levelFor(one, "delete_ref")).toBe("ask")
    expect(await levelFor(two, "create_ref")).toBe("ask")
    expect(await levelFor(token_, "create_ref")).toBe("ask")
    expect(
      await levelFor(
        one,
        "create_ref",
        new Date(Date.now() + (SESSION_ALLOW_MINUTES + 1) * 60_000),
      ),
    ).toBe("ask")

    // Never over a block.
    await writeToolAccess(
      ctx,
      token_.tokenId,
      serverId,
      "create_ref",
      "blocked",
    )
    expect(await levelFor(one, "create_ref")).toBe("blocked")
    await writeToolAccess(ctx, token_.tokenId, serverId, "create_ref", "ask")

    const [allowance] = await listTokenAllowances(ctx, token_.tokenId)
    expect(allowance).toMatchObject({ kind: "tool", toolName: "create_ref" })
    await endAllowance(
      ctx,
      token_.tokenId,
      allowance as Extract<TokenAllowance, { kind: "tool" }>,
    )
    expect(await levelFor(one, "create_ref")).toBe("ask")
  })

  it("covers the session and its helpers, whichever of them asked", async () => {
    const token_ = await token("Claude")
    const one = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const two = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const helps = (scope: GatewayScope, name: string) =>
      as(
        token_,
        makeHelperHandle(ctx.dek, token_.tokenId, {
          of: askerOfClient(scope.client)!,
          name,
          since: new Date(),
        }),
      )
    const lights = helps(one, "light switches")
    const mail = helps(one, "mail")
    const { calls, executor } = stub()

    const asked = await ask(lights, "create_ref", { ref: "a" })
    await ask(mail, "create_ref", { ref: "b" })
    await ask(one, "create_ref", { ref: "c" })
    const theirs = await ask(helps(two, "mail"), "create_ref", { ref: "d" })

    const view = (await getPermissionView(ctx, asked, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.asker?.helper?.name).toBe("light switches")

    // Told to the session as its own, by name; to a helper only what it asked.
    const own = async (scope: GatewayScope) =>
      (await ownRequests(scope)).open.map((each) => [each.own, each.helper])
    expect(await own(one)).toEqual([
      [true, "light switches"],
      [true, "mail"],
      [true, undefined],
      [false, undefined],
    ])
    expect((await ownRequests(one)).text).toContain(
      'asked by your helper "light switches"',
    )
    expect(await own(lights)).toEqual([
      [true, undefined],
      [false, undefined],
      [false, undefined],
      [false, undefined],
    ])

    await answer(asked, "allow_session", executor)
    expect(calls.map((call) => call.args.ref)).toEqual(["a", "b", "c"])
    expect(await statusOf(theirs)).toBe("pending")
    for (const scope of [one, lights, mail]) {
      expect(await levelFor(scope, "create_ref")).toBe("allowed")
    }
    expect(await levelFor(two, "create_ref")).toBe("ask")
  })

  it("counts a helper whose app names a conversation of its own as its session's", async () => {
    const token_ = await token("Claude")
    const inConversation = (id: string, session?: string): GatewayScope => ({
      ...token_,
      client: detectClient(
        { ...token_, clientProfile: null },
        {
          initialize: false,
          labels: {},
          conversation: id.repeat(64),
          ...(session ? { session } : {}),
        },
      ),
    })
    const parent = inConversation("a")
    const handle = makeHelperHandle(ctx.dek, token_.tokenId, {
      of: askerOfClient(parent.client)!,
      name: "mail",
      since: new Date(),
    })
    const helper = inConversation("b", handle)
    const id = await ask(helper, "create_ref", { ref: "a" })

    expect((await ownRequests(parent)).open).toMatchObject([
      { id, own: true, helper: "mail" },
    ])
    expect((await ownRequests(helper)).open).toMatchObject([{ id, own: true }])
    expect((await ownRequests(inConversation("b"))).open).toEqual([])

    // A session's own handle is still not read beside a conversation.
    const own = makeSessionHandle(ctx.dek, token_.tokenId)
    expect(inConversation("b", own).client!.session).toBeUndefined()

    // What the owner answered reaches the helper too.
    await decidePermission(ctx, id, "decline", { publicUrl: PUBLIC_URL })
    expect((await ownRequests(helper)).answered).toMatchObject([
      { id, own: true },
    ])
  })

  it("is not offered or taken where PCP does not know the one session", async () => {
    const token_ = await token("Claude")
    const { calls, executor } = stub()
    const other = await token("Other")
    const refused = async (id: string) => {
      expect(await offered(id)).not.toContain("allow_session")
      expect(textOf(await answer(id, "allow_session", executor))).toContain(
        "not one of the answers",
      )
    }

    // A connection's id alone, and another token's handle.
    await refused(await ask(as(token_, "ps_made_up"), "create_ref", { ref: 1 }))
    await refused(
      await ask(
        as(token_, makeSessionHandle(ctx.dek, other.tokenId)),
        "create_ref",
        { ref: 2 },
      ),
    )

    // Asked by a second session while the owner had the page open.
    const one = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const two = as(token_, makeSessionHandle(ctx.dek, token_.tokenId))
    const id = await ask(one, "create_ref", { ref: 3 })
    expect(await offered(id)).toContain("allow_session")
    expect(await ask(two, "create_ref", { ref: 3 })).toBe(id)
    await refused(id)

    expect(calls).toEqual([])
    expect(await db().apiTokenSessionAllowance.count()).toBe(0)
  })

  it("shows the owner the session and keeps its handle to itself", async () => {
    const token_ = await token("Claude")
    const handle = makeSessionHandle(ctx.dek, token_.tokenId, Date.now() - 5000)
    const scope = as(token_, handle)
    const id = await ask(
      { ...scope, client: { ...scope.client!, name: "claude-ai" } },
      "create_ref",
      { ref: "a" },
    )
    const view = (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!

    expect(view.asker).toMatchObject({ app: "claude-ai" })
    expect(view.asker!.code).toMatch(/^[0-9A-F]{4}$/)
    expect(Date.now() - view.asker!.since!.getTime()).toBeGreaterThan(4000)
    expect(JSON.stringify(view)).not.toContain(handle)

    // Over another connection it is still its own request.
    const again: GatewayScope = {
      ...scope,
      client: { ...scope.client!, sessionKey: `${token_.tokenId}\nelsewhere` },
    }
    expect(
      textOf(await checkPermission(again, id, { waitMs: 1 })),
    ).not.toContain("another")
  })
})
