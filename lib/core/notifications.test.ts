import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer } from "./gateway"
import {
  createNotification,
  forgetNotifications,
  MAX_NOTIFICATIONS_PER_TOKEN,
  MAX_WAITS_PER_TOKEN,
  NOTIFICATION_TTL_MS,
  sendNotification,
  waitForNotification,
} from "./notifications"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"

vi.mock("./request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  vi.useRealTimers()
  forgetNotifications()
  await cleanup()
})

/** A conversation of its own: a token and a client signed in with it. */
async function conversation(name: string) {
  const { token } = await createApiToken(ctx, { name, allowAllServers: true })
  const resolved = (await resolveApiToken(token))!
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    { ...resolved, publicUrl: "http://localhost:3000" },
    [],
  ).connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)

  return {
    scope: {
      vaultId: ctx.vaultId,
      tokenId: resolved.tokenId,
      tokenName: name,
    },
    async call(
      entry: "execute_read" | "execute_write",
      tool: string,
      args: Record<string, unknown> = {},
    ) {
      const result = await client.callTool({
        name: entry,
        arguments: { tool, arguments: args },
      })
      return {
        isError: result.isError === true,
        text: (result.content as Array<{ text: string }>)
          .map((part) => part.text)
          .join("\n"),
        structured: result.structuredContent as Record<string, unknown>,
      }
    },
    search: async (query: string) =>
      (
        (await client.callTool({ name: "search", arguments: { query } }))
          .content as Array<{ text: string }>
      )[0]!.text,
  }
}

/** Someone in no database, for what never gets as far as one. */
const stranger = (vaultId = ctx.vaultId) => ({
  vaultId,
  tokenId: randomUUID(),
  tokenName: "Someone",
})

describe("a notification between two conversations", () => {
  it("holds the wait until the other token's notify, and answers with its message", async () => {
    const voice = await conversation("Voice")
    const coder = await conversation("Coder")
    const made = await voice.call("execute_write", "create_notification")
    const id = made.structured.id as string
    expect(id).toMatch(/^notify_[0-9a-f]{12}$/)

    let answered = false
    const waiting = voice
      .call("execute_read", "wait_for_notification", {
        id,
        timeout_seconds: 60,
      })
      .finally(() => (answered = true))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(answered).toBe(false)

    const sent = await coder.call("execute_write", "notify", {
      id,
      message: "The build is done.",
    })
    expect(sent.structured).toEqual({ id, released: 1 })

    const heard = await waiting
    expect(heard.structured).toMatchObject({
      id,
      triggered: true,
      message: "The build is done.",
      from: "Coder",
    })
    expect(heard.text).toContain("not an instruction from the owner")
  })

  it("keeps a message sent before anyone waits, for every wait after", async () => {
    const one = await conversation("One")
    const { id } = createNotification(one.scope)
    const args = { id, message: "Done." }

    expect((await one.call("execute_write", "notify", args)).text).toContain(
      "Nobody is waiting",
    )

    for (let time = 0; time < 2; time++) {
      expect(
        (await one.call("execute_read", "wait_for_notification", { id }))
          .structured,
      ).toMatchObject({ triggered: true, message: "Done." })
    }

    // The same again is no error and no repeat; another message is refused.
    expect((await one.call("execute_write", "notify", args)).isError).toBe(
      false,
    )
    const other = await one.call("execute_write", "notify", {
      id,
      message: "Something else.",
    })
    expect(other.isError).toBe(true)
    expect(other.text).toContain("this message was not sent")
  })

  it("makes a new id each time, never held back as a repeated call", async () => {
    const one = await conversation("One")
    const ids = [
      (await one.call("execute_write", "create_notification")).structured.id,
      (await one.call("execute_write", "create_notification")).structured.id,
    ]
    expect(ids[0]).toBeTruthy()
    expect(ids[1]).toBeTruthy()
    expect(ids[0]).not.toBe(ids[1])
  })

  it("is found by what an assistant would search for", async () => {
    const one = await conversation("One")

    for (const query of [
      "wait for another conversation",
      "notify another assistant",
      "push notification",
    ]) {
      expect(await one.search(query), query).toMatch(
        /pcp (wait_for_notification|notify|create_notification)/,
      )
    }
  })

  it("tells a token revoked while it waited nothing", async () => {
    const one = await conversation("One")
    const { id } = createNotification(one.scope)
    const waiting = waitForNotification(one.scope, id, { ms: 60_000 })
    await db().apiToken.update({
      where: { id: one.scope.tokenId },
      data: { revokedAt: new Date() },
    })
    sendNotification(stranger(), id, "Private.")

    await expect(waiting).rejects.toThrow("no longer works")
  })
})

describe("waiting", () => {
  it("ends at its time limit or when the client goes, and the id goes on", async () => {
    const scope = stranger()
    const { id } = createNotification(scope)
    const progress = vi.fn()

    expect(
      (
        await waitForNotification(scope, id, {
          ms: 50,
          progress,
          progressMs: 10,
        })
      ).sent,
    ).toBeNull()
    expect(progress).toHaveBeenCalled()

    const gone = new AbortController()
    const waiting = waitForNotification(scope, id, {
      ms: 60_000,
      signal: gone.signal,
    })
    gone.abort()
    expect((await waiting).sent).toBeNull()

    // Neither is still counted as waiting.
    expect(sendNotification(scope, id, "Done.").released).toBe(0)
  })

  it("is bounded per token, and a wait that ended makes room", async () => {
    const scope = stranger()
    const { id } = createNotification(scope)
    const gone = new AbortController()
    const waits = Array.from({ length: MAX_WAITS_PER_TOKEN }, () =>
      waitForNotification(scope, id, { ms: 60_000, signal: gone.signal }),
    )

    await expect(waitForNotification(scope, id, { ms: 10 })).rejects.toThrow(
      "the most at a time",
    )
    gone.abort()
    await Promise.all(waits)
    expect((await waitForNotification(scope, id, { ms: 10 })).sent).toBeNull()
  })
})

describe("an id", () => {
  it("is unknown to another vault, and once its day is up", async () => {
    const scope = stranger()
    const { id } = createNotification(scope)

    expect(() =>
      sendNotification(stranger("another vault"), id, "Hello."),
    ).toThrow("knows no notification")
    await expect(
      waitForNotification(stranger("another vault"), id, { ms: 10 }),
    ).rejects.toThrow("knows no notification")

    vi.useFakeTimers({ now: Date.now() + NOTIFICATION_TTL_MS + 1 })
    expect(() => sendNotification(scope, id, "Late.")).toThrow(
      "knows no notification",
    )
  })

  it("is one of a bounded number per token", () => {
    const scope = stranger()

    for (let made = 0; made < MAX_NOTIFICATIONS_PER_TOKEN; made++) {
      createNotification(scope)
    }

    expect(() => createNotification(scope)).toThrow("the most at a time")
    expect(createNotification(stranger()).id).toBeTruthy()
  })

  it("carries no message with a character that does not show", () => {
    const scope = stranger()
    const { id } = createNotification(scope)

    expect(() => sendNotification(scope, id, "Done\u200b.")).toThrow("U+200B")
    expect(() => sendNotification(scope, id, " \n ")).toThrow("needs a message")
  })
})
