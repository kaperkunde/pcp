/**
 * PCP's limits on how often a token makes one kind of call: the refusal says
 * how long until the next one is taken, in words and as retryAfterMs, on
 * every way to an assistant (the served tool, a program, a family's tool).
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { checkRateLimit, resetRateLimits } from "@kaperkunde/security"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { callBrowserTool } from "./browser/call"
import { BROWSER_ACTIONS } from "./browser/limits"
import { overLimit, requireUnderLimit } from "./call-limit"
import type { VaultContext } from "./context"
import { RateLimitedError } from "./errors"
import { buildGatewayServer } from "./gateway"
import { PROGRAM_TOOL_NAMES } from "./program-tools"
import { appendRequestLog } from "./request-log"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"

vi.mock("./request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

const MINUTES = 60_000
const AT = new Date("2027-01-01T12:00:00Z").getTime()

afterEach(() => {
  vi.useRealTimers()
  resetRateLimits()
})

describe("a call limit", () => {
  it("refuses past its count with the time left in the window, then takes calls again", () => {
    vi.useFakeTimers({ now: AT, toFake: ["Date"] })
    const limit = { max: 2, windowMs: 10 * MINUTES }
    const call = () => requireUnderLimit("k", limit, "memory changes")
    call()
    vi.setSystemTime(AT + 4 * MINUTES)
    call()
    vi.setSystemTime(AT + 4 * MINUTES + 500)

    expect(call).toThrow(RateLimitedError)
    const over = overLimit("k", limit, "memory changes")!
    expect(over.retryAfterMs).toBe(6 * MINUTES - 500)
    // Rounded up: a second too early would be refused again.
    expect(over.message).toBe(
      "That is a lot of memory changes in a short time. Nothing was done; try again in 360 s.",
    )

    // Being refused does not put the end off.
    vi.setSystemTime(AT + 4 * MINUTES + 500 + over.retryAfterMs)
    expect(call).not.toThrow()
  })
})

describe("a token over a limit", () => {
  let cleanup: () => Promise<void>
  let ctx: VaultContext
  let client: Client
  let tokenId: string

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
    ctx = await setupVault({
      name: "Ada",
      password: "correct horse battery staple",
    })
    const { token } = await createApiToken(ctx, {
      name: "Busy",
      allowAllServers: true,
      keepMemories: true,
      webFetch: true,
      runCode: true,
      builtinTools: [...PROGRAM_TOOL_NAMES],
    })
    const resolved = (await resolveApiToken(token))!
    tokenId = resolved.tokenId
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(
      { ...resolved, publicUrl: "http://localhost:3000" },
      [],
    ).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    vi.mocked(appendRequestLog).mockClear()
    // The windows began a while ago, so what is left is not their length.
    vi.useFakeTimers({ now: AT, toFake: ["Date"] })
  })

  afterEach(async () => {
    await client.close()
    await cleanup()
  })

  /** Uses a limit up, and lets `later` of its window pass. */
  function spend(key: string, max: number, windowMs: number, later: number) {
    for (let count = 0; count < max; count++) {
      checkRateLimit(key, { max, windowMs })
    }
    vi.setSystemTime(Date.now() + later)
  }

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args })
    return {
      isError: result.isError === true,
      text: (result.content as Array<{ text?: string }>)
        .map((part) => part.text ?? "")
        .join("\n"),
      error: result._meta?.["gg.pcp/error"],
    }
  }

  it("hears when its next memory change is taken, and still reads", async () => {
    spend(`memory:${tokenId}`, 60, 10 * MINUTES, 3 * MINUTES)
    const write = {
      tool: "memory",
      arguments: {
        command: "create",
        path: "/memories/tea.md",
        file_text: "Oolong.",
      },
    }

    const refused = await call("execute_destructive", write)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("try again in 420 s.")
    expect(refused.error).toEqual({
      code: "rate_limited",
      retryAfterMs: 7 * MINUTES,
    })
    expect(appendRequestLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "memory", ok: false }),
    )
    expect(
      (
        await call("execute_read", {
          tool: "read_memory",
          arguments: { command: "view", path: "/memories" },
        })
      ).isError,
    ).toBe(false)

    // The same call, once the time is up: no repeat of one that did nothing.
    vi.setSystemTime(Date.now() + 7 * MINUTES)
    expect((await call("execute_destructive", write)).isError).toBe(false)
  })

  it("hears it from a tool whose limit is outside the gateway", async () => {
    spend(`notifications:${tokenId}`, 60, MINUTES, 20_000)

    expect(
      (
        await call("execute_write", {
          tool: "notify",
          arguments: { id: "abc", message: "Done." },
        })
      ).error,
    ).toEqual({ code: "rate_limited", retryAfterMs: 40_000 })
  })

  it("hears it in a program, as fields of the error", async () => {
    spend(`web_fetch:${tokenId}`, 1000, 10 * MINUTES, MINUTES)

    const ran = await call("run_destructive", {
      code: `try { await pcp.call("pcp", "web_fetch", { url: "https://example.com/" }) }
catch (error) { return { code: error.code, retryAfterMs: error.retryAfterMs } }`,
    })
    expect(ran.text).toContain("rate_limited")
    expect(ran.text).toContain(String(9 * MINUTES))
  })

  it("hears it from the browser", async () => {
    spend(
      `browser:${tokenId}`,
      BROWSER_ACTIONS.max,
      BROWSER_ACTIONS.windowMs,
      MINUTES,
    )

    const result = await callBrowserTool(
      ctx,
      { id: "browser", name: "Browser", slug: "browser" },
      "tabs",
      { action: "list" },
      { tokenId, publicUrl: "http://localhost:3000" },
    )
    expect(result.isError).toBe(true)
    expect(result._meta?.["gg.pcp/error"]).toEqual({
      code: "rate_limited",
      retryAfterMs: 9 * MINUTES,
    })
  })
})
