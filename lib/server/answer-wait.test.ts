import { describe, expect, it } from "vitest"

import { finishedOrRunning } from "./answer-wait"

// How long the owner's answer waits for what it runs.

const never = new Promise<never>(() => {})

describe("finishedOrRunning", () => {
  it("answers what the work came to when it ends in time", async () => {
    expect(
      await finishedOrRunning(Promise.resolve("ran"), Promise.resolve(), 1_000),
    ).toEqual({ value: "ran" })
  })

  it("answers running once claimed work takes longer", async () => {
    expect(await finishedOrRunning(never, Promise.resolve(), 5)).toBe("running")
  })

  it("waits for work that was not claimed, however long: it may be refused", async () => {
    const refused = new Promise<string>((resolve) =>
      setTimeout(() => resolve("refused"), 40),
    )

    expect(await finishedOrRunning(refused, never, 5)).toEqual({
      value: "refused",
    })
  })

  it("throws what the work threw", async () => {
    await expect(
      finishedOrRunning(Promise.reject(new Error("no")), never, 5),
    ).rejects.toThrow("no")
  })
})
