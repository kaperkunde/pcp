import type { BrowserContext } from "patchright-core"

import type { StorageState } from "./profile"

/**
 * The sign-ins two contexts share: the snapshot context and the one tabs
 * are in while they are at a private address (runtime.ts PrivateContext),
 * which starts from the first one's state. Each has its own proxy, so each
 * has its own connections, cache and cookie jar; what a site gave the
 * browser in one is carried to the other here.
 *
 * Cookies go both ways, live: what one of them changed since both last held
 * the same goes to the other, a removal too, and one both changed stays as
 * it is in each. Local storage and IndexedDB cannot be written into a
 * context with pages open, so they are put together when the profile is
 * saved, whole per origin, from the context that opened a page there last;
 * the other context sees them once the browser starts again.
 */

type Cookie = StorageState["cookies"][number] & { partitionKey?: string }

export type SharedSignIns = {
  /**
   * The state to save as the vault's profile: the snapshot context's, with
   * what the other holds. Shares the cookies first.
   */
  storageState: BrowserContext["storageState"]
  /** Carries the cookies that changed in one context to the other. */
  shareCookies: () => Promise<void>
}

function keyOf(cookie: Cookie): string {
  return JSON.stringify([
    cookie.name,
    cookie.domain,
    cookie.path,
    cookie.partitionKey ?? null,
  ])
}

/** What a cookie holds, to compare: its expiry in whole seconds. */
function contentOf(cookie: Cookie | undefined): string | undefined {
  return (
    cookie &&
    JSON.stringify([
      cookie.value,
      Math.round(cookie.expires),
      cookie.httpOnly,
      cookie.secure,
      cookie.sameSite,
    ])
  )
}

/** A removal, as a cookie to add: one that has expired takes its place. */
function expired(cookie: Cookie): Cookie {
  return { ...cookie, value: "", expires: 1 }
}

/**
 * What to add to each jar so both hold what changed in either since `held`
 * (each cookie's content when both last held the same). Pure.
 */
export function cookieChanges(
  held: ReadonlyMap<string, string>,
  first: readonly Cookie[],
  second: readonly Cookie[],
): { toFirst: Cookie[]; toSecond: Cookie[] } {
  const a = new Map(first.map((cookie) => [keyOf(cookie), cookie]))
  const b = new Map(second.map((cookie) => [keyOf(cookie), cookie]))
  const toFirst: Cookie[] = []
  const toSecond: Cookie[] = []

  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const mine = a.get(key)
    const theirs = b.get(key)
    const before = held.get(key)

    if (contentOf(mine) === contentOf(theirs)) continue

    if (contentOf(theirs) === before) {
      toSecond.push(mine ?? expired(theirs!))
    } else if (contentOf(mine) === before) {
      toFirst.push(theirs ?? expired(mine!))
    }
  }

  return { toFirst, toSecond }
}

/** The cookies both jars hold alike, by key. */
function heldAlike(
  first: readonly Cookie[],
  second: readonly Cookie[],
): Map<string, string> {
  const b = new Map(second.map((cookie) => [keyOf(cookie), contentOf(cookie)]))
  const held = new Map<string, string>()

  for (const cookie of first) {
    const content = contentOf(cookie)!
    if (b.get(keyOf(cookie)) === content) held.set(keyOf(cookie), content)
  }

  return held
}

async function addCookies(
  context: BrowserContext,
  cookies: Cookie[],
): Promise<void> {
  if (cookies.length === 0) return

  try {
    await context.addCookies(cookies)
  } catch {
    // One Chromium does not take leaves the others.
    for (const cookie of cookies) {
      await context.addCookies([cookie]).catch(() => {})
    }
  }
}

/** When a context last opened a page (or a frame) at each origin. */
function watchVisits(context: BrowserContext): Map<string, number> {
  const visits = new Map<string, number>()

  context.on("request", (request) => {
    if (!request.isNavigationRequest()) return

    try {
      visits.set(new URL(request.url()).origin, performance.now())
    } catch {
      // No address, no origin.
    }
  })

  return visits
}

/** `second` was just made from `first`'s state, and has no page yet. */
export async function shareSignIns(
  first: BrowserContext,
  second: BrowserContext,
): Promise<SharedSignIns> {
  const visits = { first: watchVisits(first), second: watchVisits(second) }
  let held = heldAlike(await first.cookies(), await second.cookies())
  let sharing: Promise<void> = Promise.resolve()

  const share = async () => {
    const [mine, theirs] = await Promise.all([
      first.cookies(),
      second.cookies(),
    ])
    const { toFirst, toSecond } = cookieChanges(held, mine, theirs)

    if (toFirst.length === 0 && toSecond.length === 0) {
      held = heldAlike(mine, theirs)
      return
    }

    await addCookies(first, toFirst)
    await addCookies(second, toSecond)
    held = heldAlike(await first.cookies(), await second.cookies())
  }

  const shareCookies = () => {
    const shared = sharing.then(share)
    sharing = shared.catch(() => {})
    return shared
  }

  return {
    shareCookies,
    storageState: async (options) => {
      await shareCookies()
      const [mine, theirs] = await Promise.all([
        first.storageState(options),
        second.storageState(options),
      ])
      const later = (origin: string) =>
        (visits.second.get(origin) ?? 0) > (visits.first.get(origin) ?? 0)

      return {
        ...mine,
        origins: [
          ...mine.origins.filter(({ origin }) => !later(origin)),
          ...theirs.origins.filter(({ origin }) => later(origin)),
        ],
      }
    },
  }
}
