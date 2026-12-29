import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "./api-tokens"
import {
  checkLogDays,
  getCleanupConfig,
  saveCleanupConfig,
} from "./cleanup/state"
import type { VaultContext } from "./context"
import { db } from "./db"
import { setHostJson } from "./host-settings"
import { scratchDatabase } from "./test-db"
import {
  keepBytes,
  keepResult,
  keepWholeAnswer,
  KeptFullError,
  pruneKeptTotal,
  resultKeeper,
  resultNotices,
} from "./tool-results"
import { setupVault } from "./vault"

// What a hosted PCP keeps for a while: all tokens' kept results together
// stay within a total, and the request log within the operator's days.

let cleanup: () => Promise<void>
let ctx: VaultContext
let claude: string
let phone: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  const make = async (name: string) =>
    (await createApiToken(ctx, { name, allowAllServers: true })).id
  claude = await make("Claude")
  phone = await make("Phone")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanup()
})

function hosted(limits: Record<string, number>) {
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_LIMITS", JSON.stringify(limits))
}

const MB = 1024 * 1024

function keep(tokenId: string, chars: number, at = new Date()) {
  return keepResult(
    ctx,
    {
      tokenId,
      serverId: null,
      toolName: "tool",
      text: "x".repeat(chars),
      mediaType: "text/plain",
    },
    at,
  )
}

describe("kept results' total", () => {
  it("is every token's together, and what would pass it is not kept", async () => {
    hosted({ keptTotalMb: 16 })
    await keep(claude, 10 * MB)

    await expect(keep(phone, 7 * MB)).rejects.toBeInstanceOf(KeptFullError)
    await expect(
      keepBytes(ctx, {
        tokenId: phone,
        serverId: null,
        toolName: "tool",
        bytes: Buffer.alloc(7 * MB),
        mediaType: "application/pdf",
        name: "a.pdf",
      }),
    ).rejects.toThrow(/kept results are full/)
    expect(await db().toolResult.count()).toBe(1)
    await keep(phone, 5 * MB)
  })

  it("leaves a long answer with a note saying so", async () => {
    hosted({ keptTotalMb: 16 })
    await keep(claude, 16 * MB)
    const long = {
      content: [{ type: "text" as const, text: "y".repeat(70_000) }],
    }
    const shown = { content: [{ type: "text" as const, text: "y…" }] }

    const answer = await keepWholeAnswer(
      { raw: long, shown, whole: () => long },
      resultKeeper(ctx, phone),
      { serverId: null, toolName: "tool" },
    )
    const texts = answer.content.map((part) =>
      part.type === "text" ? part.text : "",
    )

    expect(texts[1]).toContain("did not keep the whole answer")
    expect(resultNotices(texts)).toHaveLength(1)
  })

  it("is made room in by the cleanup, the oldest first", async () => {
    hosted({ keptTotalMb: 16 })
    const now = Date.now()
    const oldest = await keep(claude, 6 * MB, new Date(now - 3000))
    const middle = await keep(phone, 6 * MB, new Date(now - 2000))
    const newest = await keep(claude, 4 * MB, new Date(now - 1000))

    expect(await pruneKeptTotal()).toBe(1)
    const left = (await db().toolResult.findMany()).map((row) => row.id)
    expect(left.sort()).toEqual([middle.id, newest.id].sort())
    expect(left).not.toContain(oldest.id)
  })

  it("has none on a self-hosted PCP", async () => {
    await keep(claude, 17 * MB)
    await keep(phone, 17 * MB)
    expect(await pruneKeptTotal()).toBe(0)
  })
})

describe("the log's days", () => {
  it("are clamped to the operator's, stored and new alike", async () => {
    await setHostJson("cleanup.config", { cron: "7 * * * *", logDays: 3000 })
    hosted({ logDays: 30 })

    expect((await getCleanupConfig()).logDays).toBe(30)
    expect(() => checkLogDays(31)).toThrow(/1 to 30 days/)
    await expect(
      saveCleanupConfig({ cron: "7 * * * *", logDays: 365 }),
    ).rejects.toThrow(/1 to 30/)

    await setHostJson("cleanup.config", null)
    expect((await getCleanupConfig()).logDays).toBe(30)

    vi.stubEnv("PCP_EDITION", "")
    expect(checkLogDays(3650)).toBe(3650)
  })
})
