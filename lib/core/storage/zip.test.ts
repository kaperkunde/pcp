import { buffer } from "node:stream/consumers"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { getServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { resultKeepers, resultOpener } from "../tool-results"
import { callServerTool, convertStore, openStorageZip } from "../upstream"
import { setupVault } from "../vault"
import { ensureOwnStore } from "./roots"

// All of PCP's own store as one zip: every folder and file, decrypted as it
// is read.

const PUBLIC = { publicUrl: "http://localhost:3000" }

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
  await cleanup()
})

async function call(
  id: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<void> {
  const keepers = resultKeepers(ctx, tokenId)
  const answer = await callServerTool(
    ctx,
    await getServer(ctx, id),
    tool,
    args,
    {
      ...PUBLIC,
      tokenId,
      keep: keepers.text,
      keepBytes: keepers.bytes,
      open: resultOpener(ctx, tokenId),
    },
  )
  expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy()
}

/** A zip's stored entries by name, from its central directory. */
function unzip(zip: Buffer): Map<string, string> {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06"))
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  const files = new Map<string, string>()

  for (let i = 0; i < count; i++) {
    expect(zip.readUInt16LE(at + 10)).toBe(0) // stored, not compressed
    const size = zip.readUInt32LE(at + 24)
    const nameLength = zip.readUInt16LE(at + 28)
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength)
    const local = zip.readUInt32LE(at + 42)
    const data =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    files.set(name, zip.toString("utf8", data, data + size))
    at +=
      46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }

  return files
}

describe("PCP files as a zip", () => {
  it("holds every file, decrypted, and empty folders", async () => {
    const id = await ensureOwnStore(ctx)
    const long = "sealed in chunks ".repeat(20_000)
    await call(id, "save_file", { path: "a.txt", text: "first file" })
    await call(id, "make_folder", { path: "notes/empty", parents: true })
    await call(id, "save_file", { path: "notes/long.txt", text: long })

    const check = async () => {
      const zip = await openStorageZip(ctx, id, PUBLIC)
      expect(zip.name).toBe("PCP files.zip")
      const files = unzip(await buffer(zip.stream))
      expect([...files.keys()].sort()).toEqual([
        "PCP files/a.txt",
        "PCP files/notes/",
        "PCP files/notes/empty/",
        "PCP files/notes/long.txt",
      ])
      expect(files.get("PCP files/a.txt")).toBe("first file")
      expect(files.get("PCP files/notes/long.txt")).toBe(long)
    }

    await check()

    // The owner may keep PCP files plain.
    for (let i = 0; i < 5; i++) {
      const step = await convertStore(ctx, id, "plain", PUBLIC)
      if (step.done) break
    }
    await check()
  })
})
