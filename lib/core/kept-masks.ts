import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "./context"
import { db } from "./db"
import { isTextType } from "./media-types"
import { makeRedactor } from "./openapi/redact"
import {
  MAX_KEPT_RESULTS_PER_TOKEN,
  openResult,
  type OpenedResult,
  type ResultKeeper,
  type ResultOpener,
} from "./tool-results"
import {
  looksLikeCredential,
  maskJson,
  maskResultWith,
  maskedValue,
  valueMasker,
  type MaskedValue,
} from "./value-masks"
import { withLeadText } from "./tools/serve"
import { scrubResult } from "./wrappers/placeholders"

/**
 * Keeping a pass-only kept result (#149, a part keep named) out of what an
 * assistant reads, when a tool hands its value back (#158): an echo, a
 * search that quotes its query, an API that answers the body it was sent.
 *
 * - In the call that was handed it: the value PCP put in for the handle is
 *   taken out of what that call shows (its answer once keep has made its
 *   handles from the answer as it came, its errors, the long texts it keeps
 *   that are not pass-only), as it is and in the forms JSON encoders write
 *   it (`passOnlyTracker`, from permissions.ts runCall and runCodeCall,
 *   where every call with a result opener is made).
 * - For as long as the result lives (a day): every answer to the token
 *   (each tool's through the gateway, a program's or a wrapper's
 *   pcp.call, a kept result read back) shows it as [kept: <id>] wherever
 *   its text has it, as it is or lightly reformatted (white space and
 *   separators out, upper case), found as the browser finds a typed secret
 *   (value-masks.ts: keyed hashes and a keyed rolling fingerprint).
 *
 * Nothing new is stored: the values are read from the token's own kept
 * rows inside the request, and only their hashes are held in memory, per
 * result, in this process, until the result expires. A value shorter than
 * MIN_KEPT_MASK_CHARS is not looked for (it would mask ordinary text), nor
 * one that does not look like a credential (looksLikeCredential: common
 * words, a short phrase, a host name, #206), nor one longer than
 * MAX_KEPT_MASK_CHARS (a whole kept answer rather than a credential).
 * Matching stays case-insensitive and normalised, as for a typed secret:
 * a credential an API or a page writes its own way is still found. Every live pass-only result of the token counts, up to
 * what a token can hold at all (MAX_MASKED_RESULTS).
 */

/** The shortest value looked for, as it is and once normalised. */
export const MIN_KEPT_MASK_CHARS = 8
/** The longest kept value looked for, in characters (or bytes of a file). */
export const MAX_KEPT_MASK_CHARS = 16_384
/**
 * The most of a token's pass-only results looked for: all it can hold
 * (MAX_KEPT_RESULTS_PER_TOKEN), so minting more of them never pushes one
 * out of the mask; only the token's own cap removes a result, and with it
 * the result itself.
 */
export const MAX_MASKED_RESULTS = MAX_KEPT_RESULTS_PER_TOKEN
/**
 * The longest form of a value the call that was handed it is scrubbed of
 * (passOnlyTracker), in characters: past it, only the masks below.
 */
const MAX_SCRUBBED_CHARS = 65_536
/** The most results whose hashes this process holds at once. */
const MAX_CACHED_RESULTS = 4_096

/** What stands in for a kept value in an answer. */
export function keptLabel(id: string): string {
  return `[kept: ${id}]`
}

/**
 * The forms a kept value is handed to a tool in (result-handles.ts
 * contentOf): its text when it has one, its bytes as base64. None for a
 * text that does not look like a credential (value-masks.ts
 * looksLikeCredential: a common word, a short phrase, a host name, a short
 * number): masking it would wipe ordinary words out of every answer and
 * out of what a program reads and writes back (#206). It stays a pass-only
 * handle all the same.
 */
function formsOf(opened: OpenedResult): string[] {
  const forms: string[] = []

  if (opened.kind === "text" || isTextType(opened.mediaType)) {
    try {
      const text = opened.text()

      if (!looksLikeCredential(text)) {
        return []
      }

      forms.push(text)
    } catch {
      // A file that does not read as text: its base64 only.
    }
  }

  forms.push(opened.bytes().toString("base64"))

  return [...new Set(forms)].filter(
    (form) => form.length >= MIN_KEPT_MASK_CHARS,
  )
}

// ---- In the call that was handed it ----------------------------------------

/**
 * Watches what a call's opener hands out: each pass-only result it opened,
 * to take its value out of what that call shows (permissions.ts runCall
 * and runCodeCall): its shaped answer, its errors, and the long texts it
 * keeps that are not pass-only (mail bodies, an answer too long to pass
 * on). Not out of the answer keep shapes: a part keep names that holds the
 * value is kept as it came, pass-only itself.
 */
export function passOnlyTracker(open: ResultOpener | undefined) {
  const opened = new Map<string, string[]>()

  const scrubbers = () =>
    [...opened]
      .map(([id, forms]) => ({
        id,
        forms,
        longest: Math.max(...forms.map((form) => form.length)),
      }))
      .filter(({ forms }) => forms.length > 0)
      .sort((a, b) => b.longest - a.longest)

  const scrubText = (text: string): string => {
    let out = text

    for (const { id, forms } of scrubbers()) {
      out = makeRedactor(forms, { replacement: keptLabel(id) }).text(out)
    }

    return out
  }

  return {
    open: open
      ? async (id: string) => {
          const result = await open(id)

          if (result?.passOnly && !opened.has(result.id)) {
            opened.set(
              result.id,
              formsOf(result).filter(
                (form) => form.length <= MAX_SCRUBBED_CHARS,
              ),
            )
          }

          return result
        }
      : undefined,

    /** A long text the call keeps, with the values out (not a pass-only one). */
    keeper(keep: ResultKeeper | undefined): ResultKeeper | undefined {
      return keep
        ? (input) =>
            keep(
              input.passOnly || opened.size === 0
                ? input
                : { ...input, text: scrubText(input.text) },
            )
        : undefined
    },

    scrubText,

    /** The answer with the values out of its texts and structured content. */
    scrub(result: CallToolResult): CallToolResult {
      let out = result

      for (const { id, forms } of scrubbers()) {
        out = scrubResult(out, forms, { replacement: keptLabel(id) })
      }

      return out
    },

    /** Every string of a value (keys too) with the values out. */
    scrubValue(value: unknown): unknown {
      let out = value

      for (const { id, forms } of scrubbers()) {
        out = makeRedactor(forms, { replacement: keptLabel(id) }).value(out)
      }

      return out
    },

    /**
     * The error with the values out of its message and its stack (an
     * internal error is logged with it); the same error.
     */
    scrubError(error: unknown): unknown {
      if (opened.size > 0 && error instanceof Error) {
        scrubErrorWith(error, scrubText)
      }

      return error
    },
  }
}

/** An error's message and stack through `scrub`, in place. */
function scrubErrorWith(error: Error, scrub: (text: string) => string): void {
  const message = scrub(error.message)

  if (message !== error.message) {
    error.message = message
  }

  if (typeof error.stack === "string") {
    const stack = scrub(error.stack)

    if (stack !== error.stack) {
      error.stack = stack
    }
  }
}

export type PassOnlyTracker = ReturnType<typeof passOnlyTracker>

// ---- For the result's life -------------------------------------------------

type Remembered = { tokenId: string; expiresAt: number; values: MaskedValue[] }

const KEY = Symbol.for("pcp.kept-masks")

/** The hashes of each result's value this process worked out, by id. */
function remembered(): Map<string, Remembered> {
  const holder = globalThis as unknown as Record<
    symbol,
    Map<string, Remembered>
  >
  holder[KEY] ??= new Map()
  return holder[KEY]
}

function remember(id: string, entry: Remembered, now: number): void {
  const cache = remembered()

  if (cache.size >= MAX_CACHED_RESULTS) {
    for (const [key, held] of cache) {
      if (held.expiresAt <= now) cache.delete(key)
    }

    // Still full: the oldest go first.
    for (const key of cache.keys()) {
      if (cache.size < MAX_CACHED_RESULTS) break
      cache.delete(key)
    }
  }

  cache.set(id, entry)
}

/** The most tokens whose built masker this process keeps. */
const MAX_CACHED_MASKERS = 64
const MASKERS = Symbol.for("pcp.kept-maskers")

/**
 * The masker last built for each token, with the ids of the results it
 * was built from (newest first): a new, expired or removed result is
 * another key, so it is built again.
 */
function maskers(): Map<
  string,
  { key: string; masker: (text: string) => string }
> {
  const holder = globalThis as unknown as Record<
    symbol,
    Map<string, { key: string; masker: (text: string) => string }>
  >
  holder[MASKERS] ??= new Map()
  return holder[MASKERS]
}

/** Forgets what this process worked out (tests). */
export function forgetKeptMasks(): void {
  remembered().clear()
  maskers().clear()
}

/**
 * What masks a text with the token's live pass-only results, each as
 * [kept: <id>]; null when it has none. One query on the token's rows; a
 * result's value is opened only the first time this process sees it.
 */
export async function keptMasker(
  ctx: VaultContext,
  tokenId: string,
  now = new Date(),
): Promise<((text: string) => string) | null> {
  return (await keptMasks(ctx, tokenId, now))?.masker ?? null
}

/** keptMasker's masker, with the ids of the results it looks for. */
async function keptMasks(
  ctx: VaultContext,
  tokenId: string,
  now = new Date(),
): Promise<{ masker: (text: string) => string; ids: string[] } | null> {
  const rows = await db().toolResult.findMany({
    where: {
      vaultId: ctx.vaultId,
      tokenId,
      passOnly: true,
      expiresAt: { gt: now },
      length: { lte: MAX_KEPT_MASK_CHARS },
    },
    select: { id: true, expiresAt: true },
    orderBy: { createdAt: "desc" },
    take: MAX_MASKED_RESULTS,
  })

  if (rows.length === 0) {
    return null
  }

  // The same results as last time: the masker built then.
  const ids = rows.map((row) => row.id)
  const key = ids.join(",")
  const built = maskers().get(tokenId)

  if (built?.key === key) {
    return { masker: built.masker, ids }
  }

  const cache = remembered()
  const values: MaskedValue[] = []

  for (const row of rows) {
    let held = cache.get(row.id)

    if (!held || held.tokenId !== tokenId) {
      // PCP's own masks, never handed out (#238 levels do not apply).
      const opened = await openResult(ctx, { tokenId, id: row.id }, now, {
        as: "owner",
      })

      held = {
        tokenId,
        expiresAt: row.expiresAt.getTime(),
        values: opened
          ? formsOf(opened)
              .filter((form) => form.length <= MAX_KEPT_MASK_CHARS * 2)
              .map((form) => maskedValue(row.id, form))
          : [],
      }
      remember(row.id, held, now.getTime())
    }

    values.push(...held.values)
  }

  const masker = valueMasker(values, {
    render: keptLabel,
    minNormalChars: MIN_KEPT_MASK_CHARS,
    // An assistant makes these values: one that repeats itself is found as
    // a whole word only, so no answer costs more than a pass (#158).
    repeating: "words",
  })

  if (!masker) {
    return null
  }

  const all = maskers()
  all.delete(tokenId)
  if (all.size >= MAX_CACHED_MASKERS) all.delete(all.keys().next().value!)
  all.set(tokenId, { key, masker })

  return { masker, ids }
}

/**
 * How many [kept: <id>] of these ids an answer shows: in its texts, else
 * (an answer whose text does not repeat it) in its structured content.
 */
export function keptPlaceholdersIn(
  result: CallToolResult,
  ids: Iterable<string>,
): number {
  const live = new Set(ids)
  const count = (text: string) => {
    let found = 0

    for (const match of text.matchAll(/\[kept: ([^\]\s]{1,64})\]/g)) {
      if (live.has(match[1]!)) found += 1
    }

    return found
  }

  let found = 0

  for (const part of result.content ?? []) {
    if (part.type === "text") found += count(part.text)
    else if (part.type === "resource" && "text" in part.resource) {
      found += count(part.resource.text)
    }
  }

  if (found === 0 && result.structuredContent !== undefined) {
    found = count(JSON.stringify(result.structuredContent))
  }

  return found
}

/**
 * The notice an answer that shows masked values starts with (#206): the
 * placeholders are not the values, and a write that holds one is refused.
 */
export function maskedNotice(count: number): string {
  return `${count === 1 ? "1 value in this answer was" : `${count} values in this answer were`} masked ([kept: …]); writing this text back will not restore ${count === 1 ? "it" : "them"}: a write that contains a placeholder is not sent, but asks the owner, who may allow it once with the value put back.`
}

/**
 * An answer to the token with its live pass-only values masked and, when
 * it shows any as [kept: <id>] (masked here, or by a program's own reads
 * before), maskedNotice in front, so an assistant does not write the text
 * back (#206). `notice: false` for an answer a program reads as a value.
 */
export async function maskKeptResult(
  ctx: VaultContext,
  tokenId: string,
  result: CallToolResult,
  { notice = true }: { notice?: boolean } = {},
): Promise<CallToolResult> {
  const masks = await keptMasks(ctx, tokenId)

  if (!masks) {
    return result
  }

  const out = maskResultWith(masks.masker, result)
  const count = notice ? keptPlaceholdersIn(out, masks.ids) : 0

  return count > 0 ? withLeadText(out, maskedNotice(count)) : out
}

/** A text for the token with its live pass-only values masked. */
export async function maskKeptText(
  ctx: VaultContext,
  tokenId: string,
  text: string,
): Promise<string> {
  const masker = await keptMasker(ctx, tokenId)
  return masker ? masker(text) : text
}

/** Every string of a value for the token (keys too), masked. */
export async function maskKeptJson(
  ctx: VaultContext,
  tokenId: string,
  value: unknown,
): Promise<unknown> {
  const masker = await keptMasker(ctx, tokenId)
  return masker ? maskJson(masker, value) : value
}

/** An error for the token with its message masked; the same error. */
export async function maskKeptError(
  ctx: VaultContext,
  tokenId: string,
  error: unknown,
): Promise<unknown> {
  if (error instanceof Error) {
    const masker = await keptMasker(ctx, tokenId)

    if (masker) {
      scrubErrorWith(error, masker)
    }
  }

  return error
}
