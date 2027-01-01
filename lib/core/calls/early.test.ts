import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { afterAnswerScope } from "../after-answer"
import { createApiToken, resolveApiToken } from "../api-tokens"
import { requestClient } from "../client-hello"
import { detectClient } from "../clients/detect"
import { makeSessionHandle } from "../clients/session-handle"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer, loadGatewayServers } from "../gateway"
import { defaultExecutor, type PermissionExecutor } from "../permissions"
import { appendRequestLog } from "../request-log"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { withCallHandle } from "../test-handles"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { freeForWords } from "../voice/background"
import { deviceChannel, forgetChannels, speak } from "../voice/channel"
import { signInPhone } from "../voice/fake-phone"
import { forgetEarlyCalls, OWNER_SPOKE, releaseCalls } from "./early"

vi.mock("../request-log", async (original) => ({
  ...(await original<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(),
}))

// A call that answers before it is done, since the owner spoke to its session
// on a voice call: the work goes on, happens once, and is collected later.

const VOICE = `vc_${"e".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string
let token: string
let clients: Client[]
/** The upstream calls under way or done, each ended by hand. */
let upstream: Array<{ end: (text: string) => void }>

const executor: PermissionExecutor = {
  ...defaultExecutor,
  callTool: (() =>
    new Promise<CallToolResult>((resolve) => {
      upstream.push({
        end: (text) => resolve({ content: [{ type: "text", text }] }),
      })
    })) as unknown as PermissionExecutor["callTool"],
}

beforeEach(async () => {
  forgetEarlyCalls()
  forgetChannels()
  upstream = []
  clients = []
  vi.mocked(appendRequestLog).mockClear()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  const { id: serverId } = await createServer(ctx, {
    name: "Builder",
    url: "https://builder.example.com/mcp",
    authType: "none",
  })
  await db().mcpTool.create({
    data: {
      id: randomUUID(),
      serverId,
      plainName: "build",
      plainDescription: "Builds.",
      plainInputSchema: JSON.stringify({ type: "object" }),
    },
  })
  ;({ id: tokenId, token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    runCode: true,
  }))
  await setToolAccess(ctx, tokenId, serverId, "build", "allowed")
})

afterEach(async () => {
  for (const each of clients) await each.close()
  forgetChannels()
  forgetEarlyCalls()
  await cleanup()
})

/** One session of the token's, told apart by its connection. */
async function session(connection: string, as = token) {
  const resolved = (await resolveApiToken(as))!
  const detected = detectClient(
    resolved,
    requestClient("{}", new Headers({ "mcp-session-id": connection })),
  )
  const scope = {
    ...resolved,
    publicUrl: "http://localhost:3000",
    client: detected,
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope), {
    executor,
  }).connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  clients.push(client)

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult
  const build = await withCallHandle(client, {
    server: "builder",
    tool: "build",
    arguments: { what: "app" },
  })

  return {
    key: detected.sessionKey,
    call,
    build: (over: Record<string, unknown> = {}) =>
      call("execute_destructive", { ...build, ...over }),
    check: (id: string) =>
      call("execute_read", { tool: "check_call", arguments: { id } }),
    release: () =>
      releaseCalls({
        vaultId: ctx.vaultId,
        tokenId,
        session: detected.sessionKey,
      }),
  }
}

const textOf = (result: CallToolResult) =>
  result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")

const idIn = (result: CallToolResult) =>
  /call_[0-9a-f]{16}/.exec(textOf(result))![0]

const started = (count = 1) =>
  vi.waitFor(() => expect(upstream).toHaveLength(count))

const logged = (tool: string) =>
  vi.mocked(appendRequestLog).mock.calls.filter(([line]) => line.tool === tool)

describe("a call the session of a voice call has open", () => {
  it("answers when the owner's words go to it, and is collected later", async () => {
    const phone = await signInPhone(ctx, { keys: false })
    const mine = await session("one")
    const channel = deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
    channel.sessionId = "session_1"
    await mine.call("execute_write", {
      tool: "speak",
      arguments: { voice_id: VOICE, text: "I'll build it.", working: true },
    })
    const building = mine.build()
    await started()

    const later = afterAnswerScope()
    await later.run(async () => freeForWords(phone.scope, channel, "session_1"))
    const drained = later.drain()
    const early = await building

    expect(early.isError).toBeFalsy()
    expect(textOf(early)).toContain(OWNER_SPOKE)
    expect(textOf(early)).toContain("nothing was stopped")
    expect(channel.activity).toMatchObject({ working: true, background: true })
    // It answers the owner, so nothing more of it is released.
    speak(channel, {
      kind: "speak",
      text: "Sure.",
      interrupt: false,
    } as unknown as Parameters<typeof speak>[1])
    await drained

    // The call's line is written once it ended, and says how it went.
    expect(logged("execute_destructive")).toHaveLength(0)
    const checking = mine.check(idIn(early))
    upstream[0]!.end("Built.")
    const collected = await checking
    expect(textOf(collected)).toContain("Built.")
    expect(collected.isError).toBeFalsy()
    expect(logged("execute_destructive")).toHaveLength(1)
    expect(upstream).toHaveLength(1)
  })

  it("is not made twice: the same call names the one going on, until it is read", async () => {
    const mine = await session("one")
    const building = mine.build()
    await started()
    expect(mine.release()).toBe(1)
    const id = idIn(await building)

    const again = await mine.build()
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain(id)
    upstream[0]!.end("Built.")
    await vi.waitFor(async () =>
      expect(textOf(await mine.build())).toContain("has ended"),
    )
    expect(upstream).toHaveLength(1)

    // Once read, the duplicate guard is what says it, as ever.
    await mine.check(id)
    expect(textOf(await mine.build())).toContain("succeeded")
    expect(upstream).toHaveLength(1)

    const onPurpose = mine.build({ rerun: true, reason: "The code changed." })
    await started(2)
    upstream[1]!.end("Built again.")
    expect(textOf(await onPurpose)).toContain("Built again.")
  })

  it("is the same call with and without the session handle, and whatever it says it is for", async () => {
    const mine = await session("one")
    const building = mine.build()
    await started()
    mine.release()
    const id = idIn(await building)

    const again = await mine.build({
      session: makeSessionHandle(ctx.dek, tokenId),
    })
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain(`is still running as ${id}`)
    const reworded = await mine.build({ why: "To try the new version." })
    expect(textOf(reworded)).toContain(`is still running as ${id}`)
    upstream[0]!.end("Built.")
    await mine.check(id)
    expect(upstream).toHaveLength(1)
  })

  it("answers as ever when it ends in a moment", async () => {
    const mine = await session("one")
    const building = mine.build()
    await started()
    mine.release()
    upstream[0]!.end("Built.")

    expect(textOf(await building)).toBe("Built.")
    expect(mine.release()).toBe(0)
  })

  it("leaves the calls of the token's other sessions alone", async () => {
    const mine = await session("one")
    const other = await session("two")
    const building = other.build()
    await started()

    expect(mine.release()).toBe(0)
    upstream[0]!.end("Built.")
    expect(textOf(await building)).toBe("Built.")
  })
})

it("has a program answer that it goes on, with its run's id", async () => {
  const mine = await session("one")
  const running = mine.call("run_destructive", {
    code: 'return await pcp.call("builder", "build", {})',
  })
  await started()
  mine.release()
  const early = textOf(await running)

  expect(early).toContain(OWNER_SPOKE)
  const id = /run_[0-9a-f]{16}/.exec(early)![0]
  const checking = mine.call("execute_read", {
    tool: "check_run",
    arguments: { id },
  })
  await vi.waitFor(() => expect(mine.release()).toBe(1))
  expect(textOf(await checking)).toContain("still running")

  upstream[0]!.end("Built.")
  const ended = await mine.call("execute_read", {
    tool: "check_run",
    arguments: { id },
  })
  expect(textOf(ended)).toContain("Built.")
})

it("frees a check that waits, and keeps an id to its own token", async () => {
  const mine = await session("one")
  const building = mine.build()
  await started()
  mine.release()
  const id = idIn(await building)

  const checking = mine.check(id)
  await vi.waitFor(() => expect(mine.release()).toBe(1))
  expect(textOf(await checking)).toContain("is still running")

  const { token: another } = await createApiToken(ctx, {
    name: "Another",
    allowAllServers: true,
  })
  const stranger = await session("three", another)
  expect(textOf(await stranger.check(id))).toContain("knows no call")
  upstream[0]!.end("Built.")
  expect(textOf(await mine.check(id))).toContain("Built.")
})

it("goes on when the client leaves after the early answer", async () => {
  const mine = await session("one")
  const building = mine.build()
  await started()
  mine.release()
  const id = idIn(await building)
  await clients[0]!.close()

  upstream[0]!.end("Built.")
  const back = await session("four")
  expect(textOf(await back.check(id))).toContain("Built.")
})
