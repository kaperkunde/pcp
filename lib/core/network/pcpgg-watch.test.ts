import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { scratchDatabase } from "../test-db"
import {
  clearPcpggConfig,
  PCPGG_RESTART_AFTER_MS,
  savePcpggConfig,
} from "./pcpgg"
import { networkIdle, reconcileNetwork, setNetworkRestart } from "./runtime"

// The restart when pcp.gg stays out of reach: the real connector, over a
// WebSocket the test closes or answers, with the clock in the test's hands.

const MINUTE = 60_000

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = []
  binaryType = "arraybuffer"
  bufferedAmount = 0

  constructor() {
    super()
    FakeSocket.all.push(this)
  }

  send() {}

  close(code = 1000) {
    this.dispatchEvent(Object.assign(new Event("close"), { code }))
  }

  online() {
    const data = JSON.stringify({ type: "ready", hostnames: [] })
    this.dispatchEvent(Object.assign(new Event("message"), { data }))
  }
}

let cleanup: () => Promise<void>
const restart = vi.fn()

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  FakeSocket.all = []
  restart.mockClear()
  vi.stubGlobal("WebSocket", FakeSocket)
  vi.useFakeTimers()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  setNetworkRestart(restart)
})

afterEach(async () => {
  await clearPcpggConfig()
  await reconcileNetwork()
  await networkIdle()
  setNetworkRestart(null)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanup()
})

async function connect() {
  await savePcpggConfig({
    key: "pcpgg_alice_0123456789abcdefghijklmnop",
    agreed: true,
  })
  await reconcileNetwork()
}

const socket = () => FakeSocket.all.at(-1)!

/** Lets `ms` pass, ending every attempt with `code` as it is made. */
async function failFor(ms: number, code = 1006) {
  const seen = new Set<FakeSocket>()

  for (let passed = 0; passed < ms; passed += 1_000) {
    const latest = socket()

    if (!seen.has(latest)) {
      seen.add(latest)
      latest.close(code)
    }

    await vi.advanceTimersByTimeAsync(1_000)
  }
}

describe("restarting when pcp.gg stays out of reach", () => {
  it("restarts once after ten minutes of failures", async () => {
    await connect()
    await failFor(PCPGG_RESTART_AFTER_MS - 1_000)
    expect(restart).not.toHaveBeenCalled()

    await failFor(5 * MINUTE)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(console.error).toHaveBeenCalledWith(
      "[pcp.gg] Could not reach pcp.gg for 10 minutes; restarting PCP to get a fresh network.",
    )
  })

  it("counts an attempt that never ends", async () => {
    await connect()
    await vi.advanceTimersByTimeAsync(PCPGG_RESTART_AFTER_MS)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it("starts again from a successful connection", async () => {
    await connect()
    await failFor(9 * MINUTE)
    await vi.advanceTimersByTimeAsync(MINUTE / 2)
    socket().online()
    await vi.advanceTimersByTimeAsync(20 * MINUTE)
    expect(restart).not.toHaveBeenCalled()

    // Dropped: ten more minutes from here.
    await failFor(9 * MINUTE)
    expect(restart).not.toHaveBeenCalled()
    await failFor(2 * MINUTE)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["refused the key", 4001],
    ["revoked the key", 4004],
    ["has the key connected elsewhere", 4002],
    ["did not understand PCP", 4003],
    ["is busy", 4005],
  ])("never restarts when pcp.gg %s", async (_name, code) => {
    await connect()
    await failFor(30 * MINUTE, code)
    expect(restart).not.toHaveBeenCalled()
  })

  it("never restarts with pcp.gg off", async () => {
    await reconcileNetwork()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(restart).not.toHaveBeenCalled()

    // Nor once it is turned off while failing.
    await connect()
    await failFor(5 * MINUTE)
    await clearPcpggConfig()
    const off = reconcileNetwork()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    await off
    expect(restart).not.toHaveBeenCalled()
  })
})
