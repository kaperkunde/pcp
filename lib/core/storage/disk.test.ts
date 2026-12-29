import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { diskNotices } from "../owner-notices"
import { getServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { resultKeepers, resultOpener } from "../tool-results"
import { callServerTool } from "../upstream"
import { setupVault } from "../vault"
import { refuseFullDisk, setDiskReader } from "./disk"
import { ensureOwnStore } from "./roots"

// The data disk: the owner is told at 80%, and PCP's own store takes no
// new file at 95%, in every edition.

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  }))
})

afterEach(async () => {
  setDiskReader(null)
  await cleanup()
})

const GB = 1024 ** 3

/** A disk of 100 GB with `used` of them used. */
function disk(used: number) {
  setDiskReader(() => ({ usedBytes: used * GB, freeBytes: (100 - used) * GB }))
}

async function call(
  id: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const keepers = resultKeepers(ctx, tokenId)
  return callServerTool(ctx, await getServer(ctx, id), tool, args, {
    publicUrl: "http://localhost:3000",
    tokenId,
    keep: keepers.text,
    keepBytes: keepers.bytes,
    open: resultOpener(ctx, tokenId),
  })
}

describe("the disk notice", () => {
  it("says nothing below 80%, then warns", async () => {
    disk(79)
    expect(await diskNotices()).toEqual([])

    disk(83)
    const [warning] = await diskNotices()
    expect(warning?.title).toContain("83% full")
    expect(warning?.href).toBe("/files")

    disk(96)
    expect((await diskNotices())[0]?.detail).toContain("takes nothing new")
  })
})

describe("writes to PCP files", () => {
  it("are refused at 95% with why, while reading and deleting go on", async () => {
    const id = await ensureOwnStore(ctx)
    disk(50)
    const saved = await call(id, "save_file", { path: "a.txt", text: "hello" })
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy()

    disk(95)
    const refused = await call(id, "save_file", { path: "b.txt", text: "no" })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain("95% full")
    expect((await call(id, "get_file", { path: "a.txt" })).isError).toBeFalsy()
    expect((await call(id, "delete", { path: "a.txt" })).isError).toBeFalsy()
  })

  it("go on just under it", () => {
    disk(94)
    expect(() => refuseFullDisk()).not.toThrow()
  })
})
