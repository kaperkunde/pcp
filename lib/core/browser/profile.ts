import { createHash } from "node:crypto"

import type { BrowserContext } from "patchright-core"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString } from "../crypto"
import { db } from "../db"
import { invalid } from "../errors"
import { MAX_PROFILE_BYTES } from "./limits"

/**
 * The browser's sign-ins between runs: its cookies, local storage and
 * IndexedDB, as Playwright's storage state, kept in `browser_profile`
 * encrypted under the vault's data key ("browser_profile:<vaultId>"). The
 * browser itself keeps nothing on disk: its context lives in memory and is
 * started from this, and saved back to it while a request (an assistant's
 * call, or the owner's input) holds the key. Sign-ins come from the
 * browser's use, or from the owner's import of one made elsewhere
 * (sign-in-import.ts).
 */

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>

/** Playwright's IndexedDB dump, which its types leave out of the state. */
type IdbStore = {
  keyPath?: string
  keyPathArray?: string[]
  autoIncrement?: boolean
  records: { key?: unknown; keyEncoded?: unknown }[]
}
type IdbDatabase = { name: string; stores: IdbStore[] }
type Origin = StorageState["origins"][number] & { indexedDB?: IdbDatabase[] }

export type ProfileSummary = {
  sites: number
  cookies: number
  size: number
  /** IndexedDB was left out to fit. */
  partial: boolean
  savedAt: Date
}

function aad(vaultId: string): string {
  return `browser_profile:${vaultId}`
}

export async function loadProfile(
  ctx: VaultContext,
): Promise<StorageState | null> {
  const row = await db().browserProfile.findUnique({
    where: { vaultId: ctx.vaultId },
  })

  if (!row) {
    return null
  }

  try {
    return JSON.parse(
      decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(ctx.vaultId)),
    ) as StorageState
  } catch (error) {
    // A profile that does not open starts the browser signed out rather
    // than not at all; the owner can forget it on the Browser page.
    console.error("[browser] the saved profile could not be read", error)
    return null
  }
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname
  } catch {
    return "an unnamed site"
  }
}

/**
 * Whether Chromium can add this database's records back. A store with
 * out-of-line keys and no key generator needs every record's key, and
 * Playwright's storage script saves none for a key that is falsy (0, ""):
 * it keeps neither `key` nor `keyEncoded`, and the restore then throws
 * "Failed to execute 'add' on 'IDBObjectStore'", which fails the whole
 * context. A state holding one cannot start the browser at all.
 */
function restorable(database: IdbDatabase): boolean {
  return database.stores.every(
    (store) =>
      store.keyPath !== undefined ||
      store.keyPathArray !== undefined ||
      store.autoIncrement ||
      store.records.every(
        (record) => record.key !== undefined || record.keyEncoded !== undefined,
      ),
  )
}

/**
 * The state without the IndexedDB databases that cannot be restored, whole
 * (a store missing from a database its site versioned would break the site
 * worse than no database). Cookies, local storage and every other database
 * stay, so sign-ins survive. Names only the sites it changed, never a value.
 */
export function restorableState(
  state: StorageState,
  warn: (site: string) => void = (site) =>
    console.warn(
      `[browser] left out IndexedDB data of ${site} that cannot be restored`,
    ),
): StorageState {
  let changed = false
  const origins = (state.origins as Origin[]).map((origin) => {
    const kept = origin.indexedDB?.filter(restorable)

    if (!origin.indexedDB || kept?.length === origin.indexedDB.length) {
      return origin
    }

    changed = true
    warn(hostOf(origin.origin))
    return { ...origin, indexedDB: kept }
  })

  return changed ? { ...state, origins } : state
}

/** The state with no IndexedDB at all: cookies and local storage only. */
export function withoutIndexedDb(state: StorageState): StorageState {
  return {
    ...state,
    origins: (state.origins as Origin[]).map(
      ({ indexedDB: _dropped, ...origin }) => origin,
    ),
  }
}

/**
 * Starts a context from the saved state. The state is made restorable
 * first; if Chromium still refuses it, again without IndexedDB, then
 * without anything saved, so a saved state can never block the browser.
 */
export async function newContextFromProfile<T>(
  state: StorageState | null,
  make: (state: StorageState | undefined) => Promise<T>,
  warn: (message: string) => void = (message) =>
    console.warn(`[browser] ${message}`),
): Promise<T> {
  if (!state) return make(undefined)

  const clean = restorableState(state)

  try {
    return await make(clean)
  } catch (error) {
    if (!/storage state/i.test(String(error))) throw error
  }

  const sites = (clean.origins as Origin[])
    .filter((origin) => origin.indexedDB?.length)
    .map((origin) => hostOf(origin.origin))

  warn(
    `the saved sign-ins did not restore; retrying without IndexedDB (${[...new Set(sites)].join(", ") || "no site"})`,
  )

  try {
    return await make(withoutIndexedDb(clean))
  } catch (error) {
    if (!/storage state/i.test(String(error))) throw error
  }

  warn("the saved sign-ins did not restore; starting signed out")
  return make(undefined)
}

/** The sites a state holds something for: cookie domains and origins. */
export function sitesOf(state: StorageState): number {
  const hosts = new Set<string>()

  for (const cookie of state.cookies) {
    hosts.add(cookie.domain.replace(/^\./, "").toLowerCase())
  }

  for (const origin of state.origins) {
    try {
      hosts.add(new URL(origin.origin).hostname.toLowerCase())
    } catch {
      // An origin Playwright could not name is not a site.
    }
  }

  return hosts.size
}

/** The state as saved: whole if it fits, else without IndexedDB, else cookies only. */
export function fitProfile(
  whole: StorageState,
  withoutIndexedDb: () => Promise<StorageState>,
): Promise<{ json: string; state: StorageState; partial: boolean }> {
  const json = JSON.stringify(whole)

  if (Buffer.byteLength(json) <= MAX_PROFILE_BYTES) {
    return Promise.resolve({ json, state: whole, partial: false })
  }

  return withoutIndexedDb().then((smaller) => {
    const text = JSON.stringify(smaller)

    if (Buffer.byteLength(text) <= MAX_PROFILE_BYTES) {
      return { json: text, state: smaller, partial: true }
    }

    const cookiesOnly: StorageState = { cookies: smaller.cookies, origins: [] }
    const last = JSON.stringify(cookiesOnly)

    if (Buffer.byteLength(last) > MAX_PROFILE_BYTES) {
      throw new Error("the browser's cookies alone are over the limit")
    }

    return { json: last, state: cookiesOnly, partial: true }
  })
}

/**
 * Saves the context's state for the vault. Returns the hash of what was
 * saved, so an unchanged state is not written again.
 */
export async function saveProfile(
  ctx: VaultContext,
  context: Pick<BrowserContext, "storageState">,
  { unless }: { unless?: string | null } = {},
): Promise<string | null> {
  // Never keep IndexedDB that could not be restored (restorableState).
  const whole = restorableState(await context.storageState({ indexedDB: true }))
  const { json, state, partial } = await fitProfile(whole, () =>
    context.storageState(),
  )
  const hash = createHash("sha256").update(json).digest("hex")

  if (unless && unless === hash) {
    return hash
  }

  await storeProfile(ctx, json, state, partial)
  return hash
}

/**
 * Writes `state` as the vault's profile, in place of what was kept: for a
 * profile PCP made itself (an owner's import, sign-in-import.ts), never
 * while the browser runs, which would save its own over it.
 */
export async function writeProfile(
  ctx: VaultContext,
  state: StorageState,
  { partial = false }: { partial?: boolean } = {},
): Promise<void> {
  const json = JSON.stringify(state)

  if (Buffer.byteLength(json) > MAX_PROFILE_BYTES) {
    throw invalid(
      `The sign-ins would come to more than the ${MAX_PROFILE_BYTES / 1024 / 1024} MB PCP keeps. Forget some sites first, or import fewer.`,
    )
  }

  await storeProfile(ctx, json, state, partial)
}

async function storeProfile(
  ctx: VaultContext,
  json: string,
  state: StorageState,
  partial: boolean,
): Promise<void> {
  const data = {
    ciphertext: asBytes(encryptString(ctx.dek, json, aad(ctx.vaultId))),
    sites: sitesOf(state),
    cookies: state.cookies.length,
    size: Buffer.byteLength(json),
    partial,
    savedAt: new Date(),
  }

  await db().browserProfile.upsert({
    where: { vaultId: ctx.vaultId },
    create: { vaultId: ctx.vaultId, ...data },
    update: data,
  })
}

export async function clearProfile(ctx: VaultContext): Promise<void> {
  await db().browserProfile.deleteMany({ where: { vaultId: ctx.vaultId } })
}

/** What the Browser page shows, without decrypting anything. */
export async function profileSummary(
  vaultId: string,
): Promise<ProfileSummary | null> {
  return db().browserProfile.findUnique({
    where: { vaultId },
    select: {
      sites: true,
      cookies: true,
      size: true,
      partial: true,
      savedAt: true,
    },
  })
}
