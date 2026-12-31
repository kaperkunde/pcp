import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { scratchDatabase } from "../test-db"
import {
  clearPcpggConfig,
  PCPGG_RESTART_AFTER_MS,
  savePcpggConfig,
} from "./pcpgg"
import {
  networkIdle,
  networkNotices,
  networkOverview,
  reconcileNetwork,
  setNetworkRestart,
} from "./runtime"

// A connection to pcp.gg that dies, and the restart when pcp.gg stays out of
// reach: the real connector, over a WebSocket the test closes, answers or
// leaves dead, with the clock in the test's hands.

const MINUTE = 60_000

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = []
  /** Sockets made while set are on a dead line: close() never finishes. */
  static deadLine = false
  binaryType = "arraybuffer"
  bufferedAmount = 0
  dead = FakeSocket.deadLine
  ended = false

  constructor() {
    super()
    FakeSocket.all.push(this)
  }

  /** pcp.gg answers pings while the line works. */
  send(data: unknown) {
    if (data === '{"type":"ping"}' && !this.dead) {
      queueMicrotask(() =>
        this.dispatchEvent(
          Object.assign(new Event("message"), { data: '{"type":"pong"}' }),
        ),
      )
    }
  }

  close(code = 1000) {
    if (!this.dead) {
      this.closed(code)
    }
  }

  /** The close event, as it arrives: at once, or when TCP gives up. */
  closed(code: number) {
    this.ended = true
    this.dispatchEvent(Object.assign(new Event("close"), { code }))
  }

  online() {
    this.dispatchEvent(new Event("open"))
    const data = JSON.stringify({ type: "ready", hostnames: [] })
    this.dispatchEvent(Object.assign(new Event("message"), { data }))
  }
}

let cleanup: () => Promise<void>
const restart = vi.fn()

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  FakeSocket.all = []
  FakeSocket.deadLine = false
  restart.mockClear()
  vi.stubGlobal("WebSocket", FakeSocket)
  vi.useFakeTimers()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  setNetworkRestart(restart)
})

afterEach(async () => {
  // The line comes back, so stopping the connector closes at once.
  for (const socket of FakeSocket.all) {
    socket.dead = false
  }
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

/** What the owner's Network page shows for pcp.gg. */
const shownState = async () => (await networkOverview()).pcpgg?.state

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

describe("a connection to pcp.gg that dies without closing", () => {
  it("is online again within a minute, and stays so when the old one closes late", async () => {
    await connect()
    const lost = socket()
    lost.online()
    expect(await shownState()).toBe("online")

    // A cable pulled, or another network and address: new connections work.
    lost.dead = true
    // pcp.gg answers the next attempt as it is made: one left unanswered is
    // given up in its turn, and would not be the second any more.
    let waited = 0

    while (socket() === lost && waited < MINUTE) {
      await vi.advanceTimersByTimeAsync(1_000)
      waited += 1_000
    }

    expect(FakeSocket.all.length).toBe(2)
    socket().online()
    expect(await shownState()).toBe("online")

    // pcp.gg let the old connection go for the new one, heard late.
    lost.closed(4002)
    await vi.advanceTimersByTimeAsync(20 * MINUTE)
    expect(await shownState()).toBe("online")
    expect(FakeSocket.all.length).toBe(2)
    expect(restart).not.toHaveBeenCalled()
  })

  it("keeps trying past attempts nothing answers, and tells the owner", async () => {
    await connect()
    socket().online()
    FakeSocket.deadLine = true
    socket().dead = true
    await vi.advanceTimersByTimeAsync(5 * MINUTE)

    expect(FakeSocket.all.length).toBeGreaterThan(3)
    expect(await networkNotices()).toContainEqual({
      id: "pcpgg",
      title: "PCP is not connected to pcp.gg. It keeps trying.",
      href: "/settings#pcpgg",
    })

    // The network is back: so is PCP, with the next attempt.
    FakeSocket.deadLine = false
    const tried = FakeSocket.all.length

    while (FakeSocket.all.length === tried) {
      await vi.advanceTimersByTimeAsync(1_000)
    }

    socket().online()
    expect(await shownState()).toBe("online")
    expect(await networkNotices()).toEqual([])
  })
})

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
    await failFor(8 * MINUTE)
    // The next attempt, not one that already ended.
    while (socket().ended) {
      await vi.advanceTimersByTimeAsync(1_000)
    }
    socket().online()
    await vi.advanceTimersByTimeAsync(20 * MINUTE)
    expect(restart).not.toHaveBeenCalled()

    // Dropped: ten more minutes from here.
    await failFor(9 * MINUTE)
    expect(restart).not.toHaveBeenCalled()
    await failFor(2 * MINUTE)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it("counts from a line that went dead while online", async () => {
    await connect()
    const first = socket()
    first.online()
    await vi.advanceTimersByTimeAsync(MINUTE)

    // Pings go unanswered and nothing ever closes: the connector notices the
    // silence itself, well within a minute and a half.
    FakeSocket.deadLine = true
    first.dead = true
    let waited = 0

    while ((await shownState()) === "online" && waited < 90_000) {
      await vi.advanceTimersByTimeAsync(100)
      waited += 100
    }

    expect(await shownState()).toBe("offline")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.all.length).toBeGreaterThan(1)

    // Ten minutes from going offline, not from the silence's first ping.
    await vi.advanceTimersByTimeAsync(PCPGG_RESTART_AFTER_MS - 10_000)
    expect(restart).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it("keeps counting when the dead line's socket closes late with pcp.gg's code", async () => {
    await connect()
    const first = socket()
    first.online()
    FakeSocket.deadLine = true
    first.dead = true
    await vi.advanceTimersByTimeAsync(80_000)
    expect(FakeSocket.all.length).toBeGreaterThan(1)

    // The relay's "replaced" reaches the old socket long after.
    first.closed(4002)
    await vi.advanceTimersByTimeAsync(PCPGG_RESTART_AFTER_MS)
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
