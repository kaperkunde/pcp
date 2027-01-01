import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { db } from "./db"
import { scratchDatabase } from "./test-db"

// The one connection's turns: what a request writes on its own never becomes
// part of a transaction another request has open.

let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
})

afterEach(async () => {
  await cleanup()
})

const write = (key: string) =>
  db().hostSetting.create({ data: { key, value: "1" } })

const keys = async () =>
  (await db().hostSetting.findMany({ orderBy: { key: "asc" } })).map(
    (row) => row.key,
  )

/** Long enough for a statement that does not wait to have run. */
const aWhile = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

describe("a statement on its own while a transaction is open", () => {
  it("is kept when the transaction is undone, and never seen inside it", async () => {
    let plain: Promise<unknown> | undefined
    let seenInside: number | undefined

    await expect(
      db().$transaction(async (tx) => {
        await tx.hostSetting.create({ data: { key: "inside", value: "1" } })
        plain = write("plain").then((row) => row)
        await aWhile()
        seenInside = await tx.hostSetting.count({ where: { key: "plain" } })
        throw new Error("undone")
      }),
    ).rejects.toThrow("undone")

    await plain
    expect(seenInside).toBe(0)
    expect(await keys()).toEqual(["plain"])
  })

  it("reads only what the transaction kept", async () => {
    let read: Promise<string[]> | undefined

    await expect(
      db().$transaction(async (tx) => {
        await tx.hostSetting.create({ data: { key: "inside", value: "1" } })
        read = keys()
        await aWhile()
        throw new Error("undone")
      }),
    ).rejects.toThrow("undone")

    expect(await read).toEqual([])
  })

  it("goes on after a transaction that ran out of time", async () => {
    let plain: Promise<unknown> | undefined

    await expect(
      db().$transaction(
        async (tx) => {
          await tx.hostSetting.create({ data: { key: "inside", value: "1" } })
          plain = write("plain").then((row) => row)
          await aWhile(150)
          await tx.hostSetting.count()
        },
        { timeout: 50 },
      ),
    ).rejects.toThrow()

    await plain
    expect(await keys()).toEqual(["plain"])
  })

  it("goes on after a statement that failed, alone or in a transaction", async () => {
    await write("one")
    await expect(write("one")).rejects.toThrow()
    await expect(
      db().$transaction([write("two"), write("one")]),
    ).rejects.toThrow()

    await db().$transaction([write("three")])
    await write("four")
    expect(await keys()).toEqual(["four", "one", "three"])
  })

  it("takes its turn among many transactions", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        n % 2 === 0
          ? write(`plain-${n}`).then(() => undefined)
          : db()
              .$transaction(async (tx) => {
                await tx.hostSetting.create({
                  data: { key: `inside-${n}`, value: "1" },
                })
                throw new Error("undone")
              })
              .catch(() => undefined),
      ),
    )

    expect(await keys()).toEqual(
      Array.from({ length: 10 }, (_, n) => `plain-${n * 2}`).sort(),
    )
  })
})

describe("the client", () => {
  it("is one for every bundle's copy of the module, in production too", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.resetModules()

    try {
      const copy = await import("./db")
      expect(copy.db()).toBe(db())
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("the next test's scratch database", () => {
  it("is what db() reads once the last one is gone, whatever was asked before", async () => {
    await write("first")
    expect(await keys()).toEqual(["first"])

    await cleanup()
    ;({ cleanup } = await scratchDatabase())

    expect(await keys()).toEqual([])
    await write("second")
    expect(await keys()).toEqual(["second"])
  })
})
