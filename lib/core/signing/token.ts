import { MAX_CACHED_TOKENS } from "./limits"

/**
 * The tokens a recipe's token step got (signer.ts), in this process's
 * memory only: never stored, never exported, never handed to an
 * assistant. Keyed by the endpoint and a fingerprint of what the token was
 * got with (signer.ts cacheKey), so a changed secret, address or recipe
 * asks for a new one. Calls at the same time share one token request. At
 * most MAX_CACHED_TOKENS are kept; the oldest goes first.
 */

type Kept = { value: string; refreshAt: number }

const kept = new Map<string, Kept>()
const asking = new Map<string, Promise<Kept>>()

/** A fresh token got for `key`: the value and when to ask again. */
export type Obtained = { value: string; refreshAt: number }

/**
 * The token kept for `key` while it is fresh, else a new one from
 * `obtain`, shared with every call asking at the same time.
 */
export async function tokenFor(
  key: string,
  now: number,
  obtain: () => Promise<Obtained>,
): Promise<string> {
  const found = kept.get(key)

  if (found && now < found.refreshAt) {
    return found.value
  }

  let pending = asking.get(key)

  if (!pending) {
    pending = obtain()
      .then((token) => {
        kept.delete(key)
        kept.set(key, token)

        while (kept.size > MAX_CACHED_TOKENS) {
          kept.delete(kept.keys().next().value!)
        }

        return token
      })
      .finally(() => asking.delete(key))
    asking.set(key, pending)
  }

  return (await pending).value
}

/**
 * Forgets the token kept for `key`, the one the API refused: only while it
 * is still that one, so a token another call got meanwhile stays.
 */
export function forgetToken(key: string, value?: string): void {
  const found = kept.get(key)

  if (found && (value === undefined || found.value === value)) {
    kept.delete(key)
  }
}

/** Every token kept (tests). */
export function forgetAllTokens(): void {
  kept.clear()
  asking.clear()
}
