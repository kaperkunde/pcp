import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { databaseFile } from "./data-dir"
import { db } from "./db"
import { faultReason, internalFault } from "./internal-fault"
import { NO_FACTS } from "./repos/personal-data"
import { scrubReport } from "./support/scrub"
import { scratchDatabase } from "./test-db"

const thrownBy = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error("It did not fail.")
    },
    (error: unknown) => error,
  )

describe("the kind of a fault in the database", () => {
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
  })

  afterEach(async () => {
    await cleanup()
  })

  const write = (value = "1") =>
    db().hostSetting.create({ data: { key: "a", value } })

  it("is busy when another connection holds the lock", async () => {
    await db().hostSetting.count()
    const other = new Database(databaseFile())
    other.exec("BEGIN IMMEDIATE")
    const error = await thrownBy(write())
    other.close()

    expect(faultReason(error)).toBe("database_busy")
  }, 20_000)

  it("is busy when a transaction ran out of time", async () => {
    const error = await thrownBy(
      db().$transaction(
        async (tx) => {
          await new Promise((resolve) => setTimeout(resolve, 100))
          await tx.hostSetting.count()
        },
        { timeout: 20 },
      ),
    )

    expect(faultReason(error)).toBe("database_busy")
  })

  it("is a full disk when SQLite says so, and else the database's", async () => {
    await db().$executeRawUnsafe("PRAGMA max_page_count = 1")
    expect(faultReason(await thrownBy(write("x".repeat(3_000_000))))).toBe(
      "disk_full",
    )
    expect(
      faultReason(
        await thrownBy(
          db().hostSetting.findUniqueOrThrow({ where: { key: "none" } }),
        ),
      ),
    ).toBe("database")
  })
})

describe("internalFault", () => {
  it("reads the codes of what caused an error, one that names itself too", () => {
    const refused = Object.assign(new Error("10.0.0.7"), {
      code: "ECONNREFUSED",
    })
    expect(faultReason(new Error("failed", { cause: refused }))).toBe(
      "connection",
    )

    const loop = new Error("loop")
    loop.cause = loop
    expect(faultReason(loop)).toBe("unexpected")
    expect(faultReason("text")).toBe("unexpected")
    expect(faultReason(undefined)).toBe("unexpected")
  })

  it("never says the error's own words", () => {
    const { message } = internalFault(
      Object.assign(new Error("open /home/someone/key"), { code: "EACCES" }),
    )
    expect(message).toContain("refused access to a file")
    expect(message).not.toContain("someone")
  })

  it("has a reference that a report's scrubbing leaves in", () => {
    for (let i = 0; i < 500; i++) {
      const { message } = internalFault(new Error("x"))
      expect(scrubReport(message, { facts: NO_FACTS, max: 1000 }).text).toBe(
        message,
      )
    }
    // The likeliest to be taken for a number.
    expect(
      scrubReport("Reference err-12345678.", { facts: NO_FACTS, max: 1000 })
        .removed,
    ).toBe(0)
  })
})
