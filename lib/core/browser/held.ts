import { secretText } from "@kaperkunde/mcp"
import type { CallToolResult } from "@modelcontextprotocol/server"
import type { Page } from "patchright-core"

import {
  digestOf,
  maskedValue,
  maskResultWith,
  normalised,
  valueMasker,
  type MaskedValue,
} from "../value-masks"
import {
  ACTION_TIMEOUT_MS,
  MAX_MASKED_FRAMES,
  MIN_NORMALISED_MASK_CHARS,
} from "./limits"
import { bounded } from "./queue"

export { normalised }

/**
 * What a page holds of the secrets PCP typed into it (browser/call.ts):
 * each secret's name and keyed hashes of what its field held once typed,
 * never the value. The page holds a secret while one of its fields (in any
 * frame) has that value, as typed or as the page reformatted it (the same
 * once white space and separators are taken out and it is upper-cased, as
 * a site writes an IBAN "NL91 ABNA 0417 …"): the field it was typed into,
 * or one it was copied to. It lets go when no field has it any more: the
 * field changed, or the tab opened a new document (a navigation, a reload)
 * that does not have it. While it holds one, every answer about the page
 * shows those fields as [secret: name] and the value as that wherever it
 * appears (snapshot.ts, call.ts), and no screenshot is taken.
 *
 * Kept by page, in memory only, and saved nowhere. A tab whose page PCP
 * replaces (a reset, a move to another context) takes it all along to the
 * new page (carrySecrets), as it would keep it through a navigation.
 *
 * Besides what the page holds now, it remembers every secret PCP typed into
 * it for as long as the tab lives (typed), by the same keyed hashes: a page
 * that moved on may still repeat the value (a summary page, its console, a
 * response, an address), and every answer about the token's tabs, the logs
 * and evaluate's result mask any word of theirs whose hash is one of these,
 * and any run of their text that is the value once read the normalised way
 * (maskTyped). That run is found in one pass over the text
 * (value-masks.ts): keyed fingerprints pick the few places worth hashing,
 * so a long answer costs arithmetic per character, not a hash.
 */

type Held = MaskedValue & { name: string }

type Records = { held: WeakMap<Page, Held[]>; typed: WeakMap<Page, Held[]> }

const RECORDS = Symbol.for("pcp.browser.heldSecrets")

/**
 * What each page holds now, and what was ever typed into it. On globalThis,
 * as the browser's runtime is: a secret is often typed by a call the owner
 * allowed, in the Server Actions' bundle, and the gateway's, built apart,
 * must mask it in every later answer.
 */
function records(): Records {
  const holder = globalThis as unknown as { [RECORDS]?: Records }

  return (holder[RECORDS] ??= { held: new WeakMap(), typed: new WeakMap() })
}

const { held: HELD, typed: TYPED } = records()

function heldOf(name: string, value: string): Held {
  return { ...maskedValue(name, value), name }
}

/** Notes that a field of the page holds the secret, with the value it has. */
export function holdSecret(page: Page, name: string, value: string): void {
  if (!value) {
    return
  }

  const held = heldOf(name, value)
  const list = (HELD.get(page) ?? []).filter(
    (other) => other.digest !== held.digest,
  )
  list.push(held)
  HELD.set(page, list)
  const typed = typedOf(page)
  const known = typed.findIndex((other) => other.digest === held.digest)
  if (known >= 0) typed.splice(known, 1)
  typed.push(held)
}

/** The page's list of what was typed into it, made on first use. */
function typedOf(page: Page): Held[] {
  let typed = TYPED.get(page)

  if (!typed) {
    typed = []
    TYPED.set(page, typed)
  }

  return typed
}

/**
 * Hands what PCP typed into a tab's page to the page that takes its place.
 * Both share one list from then on, so a secret whose typing ends on the
 * old page while it is replaced counts for the new one too. What the old
 * page's fields held is looked for in the new one's, and let go when they
 * do not have it (heldValues).
 */
export function carrySecrets(from: Page, to: Page): void {
  TYPED.set(to, typedOf(from))
  const held = HELD.get(from)
  if (held) HELD.set(to, held)
}

/** Whether PCP has typed a secret into the page's tab since it opened. */
export function typedInto(page: Page): boolean {
  return (TYPED.get(page)?.length ?? 0) > 0
}

/**
 * The text with every word that is a secret PCP typed into the page shown
 * as [secret: name]: words split at white space, quotes, brackets and the
 * marks that join a form's or an address's fields, each also read as an
 * address's encoding would have it; then every run of it that is one once
 * white space and separators are out and it is upper-cased (a value the
 * page wrote its own way, within a longer word or across several).
 */
export function maskTyped(page: Page, text: string): string {
  return maskTypedIn([page], text)
}

/** maskTyped with what PCP typed into any of the pages. */
export function maskTypedIn(pages: Iterable<Page>, text: string): string {
  const masker = typedMasker(pages)
  return masker ? masker(text) : text
}

/**
 * Every string of an answer (its texts, a resource's text, the structured
 * content's strings and keys) masked as maskTyped does, with what PCP
 * typed into any of the pages: the token's tabs, for as long as each
 * lives, whichever document it shows now. Images are left as they are.
 */
export function maskTypedResult(
  pages: Iterable<Page>,
  result: CallToolResult,
): CallToolResult {
  const masker = typedMasker(pages)
  return masker ? maskResultWith(masker, result) : result
}

/** What masks the text, from what PCP typed into the pages; null for nothing. */
function typedMasker(pages: Iterable<Page>): ((text: string) => string) | null {
  const typed: Held[] = []

  for (const page of pages) typed.push(...(TYPED.get(page) ?? []))

  return valueMasker(typed, {
    render: secretText,
    minNormalChars: MIN_NORMALISED_MASK_CHARS,
  })
}

/**
 * The values of the fields in the page's frames, and whether those are all
 * of them: not when a frame could not be read, nor when the page has more
 * frames than are read.
 */
async function fieldValues(
  page: Page,
): Promise<{ values: string[]; complete: boolean }> {
  const values: string[] = []
  const frames = page.frames()

  for (const frame of frames.slice(0, MAX_MASKED_FRAMES)) {
    const found = await bounded(
      frame
        .locator("input, textarea")
        .evaluateAll((fields) =>
          fields.map(
            (field) => (field as HTMLInputElement | HTMLTextAreaElement).value,
          ),
        ),
      ACTION_TIMEOUT_MS,
      "field values",
    ).catch(() => null)

    if (found === null) {
      // A frame gone since it was listed holds nothing; a page that does
      // not answer may still hold it.
      if (!frame.isDetached()) {
        return { values, complete: false }
      }

      continue
    }

    values.push(...found)
  }

  return { values, complete: frames.length <= MAX_MASKED_FRAMES }
}

/**
 * The secrets the page still holds, and their values as its fields have
 * them now (for the answers to show as [secret: name]): a field holds one
 * when its value is the one typed, as it is or once normalised (the page
 * reformatted it). One no field has any more is let go; while not every
 * field can be read (a busy page, or one with more than MAX_MASKED_FRAMES
 * frames), every one is kept, with the values of those that were found.
 */
export async function heldValues(page: Page): Promise<{
  names: string[]
  values: Array<{ name: string; value: string }>
}> {
  const list = HELD.get(page)

  if (!list || list.length === 0) {
    return { names: [], values: [] }
  }

  const { values: fields, complete } = await fieldValues(page)
  const byDigest = new Map<string, string>()
  const byNormal = new Map<string, string>()

  for (const value of fields) {
    if (value) {
      byDigest.set(digestOf(value), value)
      const normal = normalised(value).chars
      if (normal) byNormal.set(digestOf(normal), value)
    }
  }

  const valueOf = (held: Held) =>
    byDigest.get(held.digest) ??
    (held.normal ? byNormal.get(held.normal.digest) : undefined)
  const found = list.filter((held) => valueOf(held) !== undefined)
  const kept = complete ? found : list

  if (kept.length > 0) {
    HELD.set(page, kept)
  } else {
    HELD.delete(page)
  }

  return {
    names: [...new Set(kept.map((held) => held.name))],
    values: found.map((held) => ({ name: held.name, value: valueOf(held)! })),
  }
}

/** What typedShown answers when not every frame of the page could be read. */
export const UNREAD = Symbol("unread")

/**
 * The name of a secret PCP typed into any of `pages` that `page` shows,
 * in a frame's text or a field's value, as maskTyped finds it (as typed
 * or written the page's own way); null for none, UNREAD when a frame that
 * is still there could not be read, or the page has more than
 * MAX_MASKED_FRAMES and those read show none. A picture or a PDF of the page would
 * carry what masking an answer's text cannot reach.
 */
export async function typedShown(
  page: Page,
  pages: Iterable<Page>,
): Promise<string | null | typeof UNREAD> {
  const masker = typedMasker(pages)

  if (!masker) {
    return null
  }

  const frames = page.frames()

  for (const frame of frames.slice(0, MAX_MASKED_FRAMES)) {
    const texts = await bounded(
      frame
        .locator("html")
        .evaluateAll((roots) =>
          roots.flatMap((root) => [
            (root as HTMLElement).innerText ?? root.textContent ?? "",
            ...Array.from(
              root.querySelectorAll("input, textarea"),
              (field) =>
                (field as HTMLInputElement | HTMLTextAreaElement).value,
            ),
          ]),
        ),
      ACTION_TIMEOUT_MS,
      "page text",
    ).catch(() => null)

    if (texts === null) {
      if (!frame.isDetached()) return UNREAD
      continue
    }

    for (const text of texts) {
      const masked = masker(text)

      if (masked !== text) {
        const found = /\[secret: ([^\]]+)\]/.exec(masked)
        if (found && !text.includes(found[0])) return found[1]!
      }
    }
  }

  return frames.length > MAX_MASKED_FRAMES ? UNREAD : null
}

/** The name of a secret the page still holds; null for none. */
export async function heldSecret(page: Page): Promise<string | null> {
  return (await heldValues(page)).names[0] ?? null
}
