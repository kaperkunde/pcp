import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken, revokeApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { MAX_MET_SITES } from "./fetch/limits"
import { sealedRuleKey } from "./fetch-rule-keys"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import { newId } from "./ids"
import { clearMetSites, makeRoomForSite, metSitesUse } from "./met-sites"
import { decidePermission, getPermissionView } from "./permissions"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { setupVault } from "./vault"
import {
  addFetchSite,
  decideSite,
  listFetchRules,
  setFetchRuleShared,
  setFetchSite,
} from "./web-fetch"

// The sites assistants met: they make room for new ones by themselves, and
// clearing them never touches a line that decides anything.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(() => cleanup())

async function token(name: string) {
  const { token } = await createApiToken(ctx, {
    name,
    allowAllServers: true,
    webFetch: true,
  })
  return { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
}

/** Met sites, the first one the oldest. */
async function met(tokenId: string, hosts: string[], from = 0) {
  await db().webFetchRule.createMany({
    data: hosts.map((host, index) => {
      const id = newId()
      return {
        id,
        vaultId: ctx.vaultId,
        tokenId,
        scope: tokenId,
        kind: "site",
        ...sealedRuleKey(ctx, id, "site", host),
        access: null,
        addedBy: "assistant",
        createdAt: new Date(Date.UTC(2026, 0, 1) + (from + index) * 1000),
      }
    }),
  })
}

async function hosts(tokenId: string) {
  return (await listFetchRules(ctx, tokenId)).sites
    .map((site) => site.host)
    .sort()
}

describe("room for a new site", () => {
  it("is there when the vault is full of met sites: the oldest go, and a block stays", async () => {
    const claude = await token("Claude")
    const { tokenId } = claude

    await met(
      tokenId,
      Array.from({ length: MAX_MET_SITES }, (_, at) => `s${at}.example`),
    )
    await setFetchSite(ctx, tokenId, "s0.example", "blocked")
    await met(tokenId, ["one-more.example"], MAX_MET_SITES)

    expect(
      await decideSite({ ctx, tokenId }, "new.example", "GET"),
    ).toMatchObject({ access: "ask", host: "new.example" })

    const left = new Set(await hosts(tokenId))
    expect(left.has("new.example")).toBe(true)
    expect(left.has("s0.example")).toBe(true)
    expect(left.has("s1.example")).toBe(false)
    expect(left.has(`s${MAX_MET_SITES - 1}.example`)).toBe(true)
    expect((await metSitesUse(ctx, tokenId)).all).toBeLessThanOrEqual(
      MAX_MET_SITES,
    )
    expect(
      (await decideSite({ ctx, tokenId }, "s0.example", "GET")).access,
    ).toBe("blocked")
    // The owner still adds sites.
    await addFetchSite(ctx, tokenId, {
      site: "mine.example",
      level: "allowed",
      shared: false,
    })
    // Filling the list to its limit takes seconds on a busy machine.
  }, 30_000)

  it("takes a revoked token's sites first, then those used longest ago", async () => {
    const old = await token("Old")
    const { tokenId } = await token("Claude")

    await met(tokenId, ["a.example", "b.example", "c.example"])
    await met(old.tokenId, ["old.example"], 100)
    await revokeApiToken(ctx, old.tokenId)
    await db().webFetchRule.updateMany({
      where: { tokenId, createdAt: new Date(Date.UTC(2026, 0, 1)) },
      data: { lastFetchedAt: new Date() },
    })

    await makeRoomForSite(ctx, 4)
    expect(await hosts(old.tokenId)).toEqual([])
    expect(await hosts(tokenId)).toEqual([
      "a.example",
      "b.example",
      "c.example",
    ])

    await makeRoomForSite(ctx, 3)
    expect(await hosts(tokenId)).toEqual(["a.example", "c.example"])
  })
})

describe("clearing met sites", () => {
  it("keeps every line that decides something", async () => {
    const { tokenId } = await token("Claude")
    const other = await token("Phone")

    await met(tokenId, ["met.example", "shared.example", "asked.example"])
    await met(other.tokenId, ["theirs.example", "shared.example"])
    await setFetchSite(ctx, tokenId, "asked.example", "ask")
    await addFetchSite(ctx, tokenId, {
      site: "added.example",
      level: "default",
      shared: false,
    })
    // Allowed for all tokens; the other one's own line keeps it asking.
    await setFetchSite(ctx, tokenId, "shared.example", "allowed")
    await setFetchRuleShared(ctx, tokenId, "site", "shared.example", true)

    expect(await metSitesUse(ctx, tokenId)).toMatchObject({ own: 1, all: 2 })
    expect(await clearMetSites(ctx, tokenId)).toBe(1)
    expect(await hosts(tokenId)).toEqual([
      "added.example",
      "asked.example",
      "shared.example",
    ])
    expect(await clearMetSites(ctx, null)).toBe(1)
    expect(await hosts(other.tokenId)).toEqual(["shared.example"])
    expect(
      (
        await decideSite(
          { ctx, tokenId: other.tokenId },
          "shared.example",
          "GET",
        )
      ).access,
    ).toBe("ask")
  })
})

describe("clear_sites", () => {
  let client: Client

  async function connect(scope: Awaited<ReturnType<typeof token>>) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
  }

  async function call(args: Record<string, unknown>) {
    const result = await client.callTool(entryCall("clear_sites", args))
    return (result.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("")
  }

  afterEach(() => client.close())

  it("asks the owner, tells the assistant no other token's count, and clears what was there then", async () => {
    const claude = await token("Claude")
    const phone = await token("Phone")
    await connect(claude)

    expect(await call({ reason: "Tidying up." })).toContain(
      "Nothing to propose",
    )

    await met(claude.tokenId, ["mine.example"])
    await met(phone.tokenId, ["theirs.example", "more.example"])

    const told = await call({ tokens: "all", reason: "The owner asked." })
    expect(told).toContain("Not done yet")
    expect(told).not.toContain("Sites it clears")
    expect(await hosts(claude.tokenId)).toEqual(["mine.example"])

    const row = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "met_sites_clear" },
    })
    const view = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.lines).toContain("Sites it clears: 3")
    expect(view.decisions.map((each) => each.value)).toEqual([
      "allow_once",
      "decline",
    ])

    // Met after it asked: not what the owner was shown.
    await db().permissionRequest.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - 1000) },
    })
    await decideSite({ ctx, tokenId: phone.tokenId }, "later.example", "GET")

    await decidePermission(ctx, row.id, "allow_once", { publicUrl: PUBLIC_URL })
    expect(await hosts(claude.tokenId)).toEqual([])
    expect(await hosts(phone.tokenId)).toEqual(["later.example"])
  })

  it("clears only its own token's sites unless told all", async () => {
    const claude = await token("Claude")
    const phone = await token("Phone")
    await connect(claude)
    await met(claude.tokenId, ["mine.example"])
    await met(phone.tokenId, ["theirs.example"])

    expect(await call({ reason: "Tidying up." })).toContain(
      "Sites it clears: 1",
    )
    const { id } = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL })
    expect(await hosts(claude.tokenId)).toEqual([])
    expect(await hosts(phone.tokenId)).toEqual(["theirs.example"])
  })
})
