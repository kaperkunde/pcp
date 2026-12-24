import type { BrowserContext } from "patchright-core"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { db } from "../db"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { MAX_PROFILE_BYTES } from "./limits"
import {
  clearProfile,
  fitProfile,
  loadProfile,
  newContextFromProfile,
  restorableState,
  profileSummary,
  saveProfile,
  sitesOf,
  type StorageState,
} from "./profile"

// The browser's sign-ins in the vault: encrypted with the vault's key and
// bound to the vault, counted for the page without decrypting, and cut
// down to fit when a site stores too much.

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  await cleanup()
})

const cookie = (domain: string, value = "v") => ({
  name: "sid",
  value,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
})

function contextWith(state: StorageState): BrowserContext {
  return { storageState: async () => state } as unknown as BrowserContext
}

describe("the browser's profile", () => {
  it("is saved encrypted, read back with the key, and counted without it", async () => {
    const state: StorageState = {
      cookies: [cookie(".example.com", "very-secret"), cookie("shop.example")],
      origins: [
        {
          origin: "https://app.example.org",
          localStorage: [{ name: "t", value: "1" }],
        },
      ],
    }

    const hash = await saveProfile(ctx, contextWith(state))
    expect(hash).toMatch(/^[0-9a-f]{64}$/)

    const row = await db().browserProfile.findUniqueOrThrow({
      where: { vaultId: ctx.vaultId },
    })
    expect(Buffer.from(row.ciphertext).toString("latin1")).not.toContain(
      "very-secret",
    )
    expect(await profileSummary(ctx.vaultId)).toMatchObject({
      sites: 3,
      cookies: 2,
      partial: false,
    })
    expect(await loadProfile(ctx)).toEqual(state)

    // Unchanged, it is not written again.
    const before = row.savedAt
    await saveProfile(ctx, contextWith(state), { unless: hash })
    expect(
      (
        await db().browserProfile.findUniqueOrThrow({
          where: { vaultId: ctx.vaultId },
        })
      ).savedAt,
    ).toEqual(before)

    await clearProfile(ctx)
    expect(await loadProfile(ctx)).toBeNull()
  })

  it("does not open for another vault's key", async () => {
    await saveProfile(
      ctx,
      contextWith({ cookies: [cookie("a.example")], origins: [] }),
    )
    const other = { ...ctx, dek: Buffer.alloc(32, 7) }
    expect(await loadProfile(other)).toBeNull()
  })

  it("leaves IndexedDB out, then local storage, when the whole would not fit", async () => {
    const big = "x".repeat(MAX_PROFILE_BYTES)
    const whole = {
      cookies: [cookie("a.example")],
      origins: [
        {
          origin: "https://a.example",
          localStorage: [{ name: "k", value: big }],
        },
      ],
    } as StorageState
    const smaller: StorageState = {
      cookies: [cookie("a.example")],
      origins: [
        {
          origin: "https://a.example",
          localStorage: [{ name: "k", value: "1" }],
        },
      ],
    }

    expect(await fitProfile(smaller, async () => smaller)).toMatchObject({
      partial: false,
    })
    expect(await fitProfile(whole, async () => smaller)).toMatchObject({
      state: smaller,
      partial: true,
    })
    expect(await fitProfile(whole, async () => whole)).toMatchObject({
      state: { cookies: whole.cookies, origins: [] },
      partial: true,
    })
  })

  it("counts each site once", () => {
    expect(
      sitesOf({
        cookies: [
          cookie(".example.com"),
          cookie("example.com"),
          cookie("b.example"),
        ],
        origins: [{ origin: "https://example.com", localStorage: [] }],
      }),
    ).toBe(2)
  })
})

// A store with out-of-line keys and no key generator whose records were
// saved without their keys (Playwright drops a falsy key, 0 or "") cannot
// be restored, and Chromium refused the whole context for it.
describe("a state with IndexedDB that cannot be restored", () => {
  const store = (records: object[], extra = {}) => ({
    name: "s",
    autoIncrement: false,
    indexes: [],
    records,
    ...extra,
  })
  const broken = {
    name: "broken",
    version: 1,
    stores: [store([{ value: "a" }, { key: 1, value: "b" }])],
  }
  const fine = {
    name: "fine",
    version: 1,
    stores: [
      store([{ key: 1, value: "a" }]),
      store([{ value: "x" }], { keyPath: "id" }),
      store([{ value: "y" }], { autoIncrement: true }),
    ],
  }
  const names = (s: StorageState) =>
    (s.origins[0] as { indexedDB?: { name: string }[] }).indexedDB?.map(
      (d) => d.name,
    )
  const state = {
    cookies: [cookie("example.com")],
    origins: [
      {
        origin: "https://shop.example",
        localStorage: [{ name: "token", value: "secret-value" }],
        indexedDB: [broken, fine],
      },
    ],
  } as unknown as StorageState

  it("drops the database that cannot be restored, keeping the rest", () => {
    const sites: string[] = []
    const clean = restorableState(state, (site) => sites.push(site))

    expect(clean.cookies).toEqual(state.cookies)
    expect(clean.origins[0]!.localStorage).toEqual(
      state.origins[0]!.localStorage,
    )
    expect(names(clean)).toEqual(["fine"])
    // Names the site only.
    expect(sites).toEqual(["shop.example"])
    expect(JSON.stringify(sites)).not.toContain("secret-value")
  })

  it("leaves a state with nothing wrong as it is", () => {
    const ok = { cookies: [], origins: [state.origins[0]!] } as StorageState
    ok.origins[0] = { ...ok.origins[0]!, indexedDB: [fine] } as never
    expect(restorableState(ok, () => {})).toBe(ok)
  })

  it("starts the context, cookies kept, though the state held it", async () => {
    const seen: (StorageState | undefined)[] = []
    const context = await newContextFromProfile(
      state,
      async (given) => {
        seen.push(given)
        // Chromium refuses any database a store cannot restore.
        const bad = given?.origins.some((o) =>
          (o as { indexedDB?: { name: string }[] }).indexedDB?.some(
            (d) => d.name === "broken",
          ),
        )
        if (bad)
          throw new Error("browser.newContext: Error setting storage state")
        return "context"
      },
      () => {},
    )

    expect(context).toBe("context")
    expect(seen).toHaveLength(1)
    expect(seen[0]!.cookies).toEqual(state.cookies)
  })

  it("retries without IndexedDB, then without the state", async () => {
    const seen: (StorageState | undefined)[] = []
    const warnings: string[] = []
    await newContextFromProfile(
      state,
      async (given) => {
        seen.push(given)
        if (
          given?.origins.some(
            (o) => (o as { indexedDB?: unknown[] }).indexedDB?.length,
          )
        )
          throw new Error("Error setting storage state")
        return "context"
      },
      (message) => warnings.push(message),
    )

    expect(seen).toHaveLength(2)
    expect(seen[1]!.cookies).toEqual(state.cookies)
    expect(seen[1]!.origins[0]!.localStorage).toBeDefined()
    expect(warnings.join()).toContain("shop.example")
    expect(warnings.join()).not.toContain("secret-value")

    const last: (StorageState | undefined)[] = []
    await newContextFromProfile(
      state,
      async (given) => {
        last.push(given)
        if (given) throw new Error("Error setting storage state")
        return "context"
      },
      () => {},
    )
    expect(last.at(-1)).toBeUndefined()

    await expect(
      newContextFromProfile(state, async () => {
        throw new Error("browser closed")
      }),
    ).rejects.toThrow("browser closed")
  })

  it("never saves a database that cannot be restored", async () => {
    const context = {
      storageState: async () => state,
    } as unknown as BrowserContext
    await saveProfile(ctx, context)
    const loaded = await loadProfile(ctx)

    expect(loaded!.cookies).toHaveLength(1)
    expect(names(loaded!)).toEqual(["fine"])
  })
})
