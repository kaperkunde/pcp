import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { resetRateLimits } from "@kaperkunde/security"

import { createApiToken } from "@/lib/core/api-tokens"
import type { VaultContext } from "@/lib/core/context"
import { shareResult } from "@/lib/core/file-links"
import { ensureOwnStore } from "@/lib/core/storage/roots"
import { shareStoreFile } from "@/lib/core/store-links"
import { scratchDatabase } from "@/lib/core/test-db"
import { keepBytes } from "@/lib/core/tool-results"
import { withStorageFolder } from "@/lib/core/upstream"
import { setupVault } from "@/lib/core/vault"

// The file links' route (app/api/files/[secret]/): what a file goes out as,
// and that only what no link served counts against its rate limit.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))

const { GET } = await import("@/app/api/files/[secret]/route")

const PUBLIC = { publicUrl: "https://pcp.example" }
/** More requests than the route takes from one address in a minute. */
const MANY = 70

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string

beforeEach(async () => {
  resetRateLimits()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    shareFiles: true,
  }))
})

afterEach(() => cleanup())

function get(url: string, range?: string): Promise<Response> {
  return GET(new Request(url, range ? { headers: { range } } : undefined), {
    params: Promise.resolve({ secret: url.split("/").pop()! }),
  })
}

async function shareStored(name: string): Promise<string> {
  const own = await ensureOwnStore(ctx)
  return withStorageFolder(ctx, own, PUBLIC, async (folder) => {
    await folder.save(name, Buffer.from("0123456789"), { overwrite: true })
    const link = await shareStoreFile(ctx, {
      ...PUBLIC,
      tokenId,
      storeId: own,
      folder,
      direct: true,
      path: name,
      maxBytes: 1_000,
    })
    return link.url
  })
}

async function shareKept(mediaType: string): Promise<string> {
  const kept = await keepBytes(ctx, {
    tokenId,
    serverId: null,
    toolName: "get_attachment",
    bytes: Buffer.from("<script>1</script>"),
    mediaType,
    name: "file",
  })
  return (await shareResult(ctx, { ...PUBLIC, tokenId, id: kept.id })).url
}

describe("a file link's download", () => {
  it("leaves the sandbox out for a sound or a video alone", async () => {
    for (const [name, type] of [
      ["clip.mp4", "video/mp4"],
      ["song.mp3", "audio/mpeg"],
    ] as const) {
      const response = await get(await shareStored(name), "bytes=0-")
      expect(response.status).toBe(206)
      expect(response.headers.get("content-type")).toBe(type)
      expect(response.headers.get("content-security-policy")).toBeNull()
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
      await response.arrayBuffer()
    }

    for (const name of ["page.html", "drawing.svg", "paper.pdf"]) {
      const response = await get(await shareStored(name))
      expect(response.headers.get("content-security-policy")).toBe("sandbox")
      await response.arrayBuffer()
    }
  })

  it("lets no media type an upload or a server named pass for a video", async () => {
    // A browser reads the last of several types, and +xml as a document.
    for (const type of ["video/mp4, text/html", "video/x+xml", "text/html"]) {
      const response = await get(await shareKept(type))
      expect(response.headers.get("content-security-policy")).toBe("sandbox")
    }

    const bare = await get(await shareKept("video/mp4; a=b, text/html"))
    expect(bare.headers.get("content-type")).toBe("video/mp4")
  })

  it("counts guesses against the rate limit, not what a link serves", async () => {
    const stored = await shareStored("clip.mp4")
    const kept = await shareKept("video/mp4")

    for (let use = 0; use < MANY; use++) {
      const response = await get(stored, `bytes=${use % 10}-`)
      expect(response.status).toBe(206)
      await response.body?.cancel()
      expect((await get(kept)).status).toBe(200)
    }

    const statuses = new Set<number>()
    for (let guess = 0; guess < MANY; guess++) {
      statuses.add((await get(`https://x/${"A".repeat(43)}`)).status)
    }
    expect([...statuses]).toEqual([404, 429])
  })
})
