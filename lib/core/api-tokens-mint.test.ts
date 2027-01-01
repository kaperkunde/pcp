import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"

/** What the next random secrets are; real ones once it is empty. */
const next = vi.hoisted(() => [] as string[])

vi.mock("./crypto", async (original) => {
  const crypto = await original<typeof import("./crypto")>()

  return {
    ...crypto,
    randomSecret: (bytes?: number) =>
      next.shift() ?? crypto.randomSecret(bytes),
  }
})

let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
})

afterEach(async () => {
  next.length = 0
  await cleanup()
})

it("never makes an API token that reads as a token of an app that signed in", async () => {
  const ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery",
  })
  // /mcp tells the two apart by pcp_at_, so this one would always be refused.
  next.push(`at_${"a".repeat(40)}`, `rt_${"b".repeat(40)}`, "c".repeat(43))

  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })

  expect(token).toBe(`pcp_${"c".repeat(43)}`)
  expect(await resolveApiToken(token)).not.toBeNull()
})
