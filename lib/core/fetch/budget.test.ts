import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { getHostJson } from "../host-settings"
import { callDeadline, paceSite } from "../pacing"
import { setPacingSite } from "../pacing/config"
import type { PacingOverride } from "../pacing/limits"
import { resetPacing, setPacingClock, pacedRetryAfter } from "../pacing/pace"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { runFetch } from "../web-fetch"
import {
  FETCH_BUDGET_KEY,
  forgetFetchBudget,
  spendFetch,
  spendFetchedBytes,
} from "./budget"
import type { FetchAnswer, FetchOptions } from "./fetch"
import type { FetchArgs } from "./request"
import { prepareFetch } from "./request"

// A hosted PCP's web_fetch: a floor between requests to one site whatever
// the owner sets, and a budget a day that a restart does not give back.

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  forgetFetchBudget()
  resetPacing()
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    webFetch: true,
  }))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  setPacingClock(null)
  forgetFetchBudget()
  resetPacing()
  await cleanup()
})

function hosted(webFetch: Record<string, number>) {
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_LIMITS", JSON.stringify({ webFetch }))
}

/** A fetch whose one request is the site's turn, as fetch.ts takes it. */
function fetcher(bytes = 10) {
  return async (
    args: FetchArgs,
    options?: FetchOptions,
  ): Promise<FetchAnswer> => {
    const paced = await options?.pace?.(new URL(args.url).host)

    return paced
      ? { result: paced, challenged: false }
      : {
          result: { content: [{ type: "text", text: "page" }] },
          challenged: false,
          bytes,
        }
  }
}

async function fetchPage(bytes?: number) {
  return runFetch(
    ctx,
    tokenId,
    await prepareFetch({ url: "https://example.com/" }),
    {
      publicUrl: "http://localhost:3000",
      fetcher: fetcher(bytes),
      available: async () => false,
      deadline: callDeadline(),
    },
  )
}

describe("the daily budget", () => {
  it("refuses past the requests of a day, until the next UTC day", async () => {
    hosted({ requestsPerDay: 2 })

    expect((await fetchPage()).isError).toBeFalsy()
    expect((await fetchPage()).isError).toBeFalsy()
    const third = await fetchPage()

    expect(third.isError).toBe(true)
    const wait = pacedRetryAfter(third)!
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(24 * 60 * 60_000)
    expect(JSON.stringify(third.content)).toContain("2 requests")
  })

  it("keeps the count over a restart, and starts again the next day", async () => {
    hosted({ requestsPerDay: 1 })
    const day = Date.UTC(2026, 0, 1, 12)

    expect(await spendFetch(day)).toBeNull()
    forgetFetchBudget()
    expect(await spendFetch(day)).toMatchObject({
      retryAfterMs: 12 * 60 * 60_000,
    })
    expect(await spendFetch(day + 24 * 60 * 60_000)).toBeNull()
  })

  it("counts the bytes of the pages against the MB of a day", async () => {
    hosted({ mbPerDay: 1 })

    expect((await fetchPage(1024 * 1024)).isError).toBeFalsy()
    const next = await fetchPage()

    expect(next.isError).toBe(true)
    expect(JSON.stringify(next.content)).toContain("1 MB")
  })

  it("counts nothing on a self-hosted PCP", async () => {
    vi.stubEnv("PCP_EDITION", "")

    expect((await fetchPage()).isError).toBeFalsy()
    await spendFetchedBytes(10)
    expect(await getHostJson(FETCH_BUDGET_KEY)).toBeNull()
  })
})

describe("the floor between requests to a site", () => {
  /** The waits a second request to a site sleeps, on a clock that jumps. */
  async function secondWait(): Promise<number> {
    let now = 1_000_000
    const slept: number[] = []
    setPacingClock({
      now: () => now,
      random: () => 0,
      sleep: async (ms) => {
        slept.push(ms)
        now += ms
      },
    })
    resetPacing()
    await paceSite(ctx, "example.com", "web_fetch")
    await paceSite(ctx, "example.com", "web_fetch")
    return slept.reduce((sum, ms) => sum + ms, 0)
  }

  const pace = (value: PacingOverride) =>
    setPacingSite(ctx, {
      site: "example.com",
      subdomains: false,
      pace: value,
    })

  it("holds where the owner set no pace or a faster one", async () => {
    vi.stubEnv("PCP_PACING", "")
    hosted({ minIntervalMs: 250 })

    await pace("unpaced")
    expect(await secondWait()).toBe(250)

    await pace({ minIntervalMs: 10, jitterMs: 0, burst: null })
    expect(await secondWait()).toBe(250)
  })

  it("leaves a slower pace of the owner's, and self-hosted alone", async () => {
    vi.stubEnv("PCP_PACING", "")
    hosted({ minIntervalMs: 250 })
    await pace({ minIntervalMs: 2_000, jitterMs: 0, burst: null })
    expect(await secondWait()).toBe(2_000)

    vi.stubEnv("PCP_EDITION", "")
    await pace("unpaced")
    expect(await secondWait()).toBe(0)
  })
})
