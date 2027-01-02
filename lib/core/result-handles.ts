import { invalid } from "./errors"
import { isTextType } from "./media-types"
import { resourceLimits } from "./resources/state"
import type { OpenedResult, ResultOpener } from "./tool-results"

/**
 * A handle in a call's arguments: {"$result": "<id>"} stands for a kept
 * result (lib/core/tool-results.ts) wherever a tool wants a string, so a long
 * text or a file read from one tool reaches another without passing through
 * the assistant. {"$result": id, "as": "text" | "base64"} says which form:
 *
 * - a kept text is its text, or its UTF-8 bytes as base64;
 * - a kept file is its bytes as base64, or its text when it is of a text type.
 *
 * Only an object with nothing but those keys is a handle, so an API's own
 * "$result" property is left as it is. This file reads no secret and touches
 * no database: the opener it is given does that, for one token.
 */

export const MAX_HANDLE_DEPTH = 64
export const MAX_HANDLE_NODES = 10_000
/**
 * The most characters all handles of one call may add up to is
 * `resourceLimits().resolvedChars`: twice the largest file, as base64.
 */

export type Handle = { $result: string; as?: "text" | "base64" }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The handle a value is, null when it is not one; a bad `as` is refused. */
export function parseHandle(value: unknown): Handle | null {
  if (!isRecord(value)) {
    return null
  }

  const keys = Object.keys(value)

  if (
    !keys.includes("$result") ||
    keys.some((key) => key !== "$result" && key !== "as")
  ) {
    return null
  }

  const id = value.$result

  if (typeof id !== "string" || id.length === 0 || id.length > 64) {
    return null
  }

  if (value.as !== undefined && value.as !== "text" && value.as !== "base64") {
    throw invalid(`A handle's "as" is "text" or "base64".`)
  }

  return { $result: id, ...(value.as ? { as: value.as } : {}) }
}

/**
 * The result id an object names, looser than a handle: an attachment
 * ({"$result", "name", "type"}) names one too. Used to say what a call
 * carries and to check its ids exist, never to replace anything.
 */
function referenceOf(value: unknown): string | null {
  if (!isRecord(value)) {
    return null
  }

  const id = value.$result

  return typeof id === "string" &&
    id.length > 0 &&
    id.length <= 64 &&
    Object.keys(value).every((key) => REFERENCE_KEYS.has(key))
    ? id
    : null
}

const REFERENCE_KEYS = new Set(["$result", "as", "name", "type"])

/**
 * A file argument: a handle with an optional name and type to send the
 * file under ({"$result", "name", "type"}). Null when it is not one.
 */
export function parseUploadHandle(
  value: unknown,
): { $result: string; name?: string; type?: string } | null {
  const id = referenceOf(value)

  if (!id || !isRecord(value)) {
    return null
  }

  const text = (key: string) =>
    typeof value[key] === "string" && value[key] !== ""
      ? (value[key] as string).slice(0, 255)
      : undefined

  return {
    $result: id,
    ...(text("name") ? { name: text("name") } : {}),
    ...(text("type") ? { type: text("type") } : {}),
  }
}

type Walk = { nodes: number }

function step(walk: Walk, depth: number): void {
  if (depth > MAX_HANDLE_DEPTH) {
    throw invalid(`Arguments nest deeper than ${MAX_HANDLE_DEPTH} levels.`)
  }

  if (++walk.nodes > MAX_HANDLE_NODES) {
    throw invalid(`Arguments hold more than ${MAX_HANDLE_NODES} values.`)
  }
}

function collect(
  value: unknown,
  found: Set<string>,
  walk: Walk,
  depth: number,
  loose: boolean,
): void {
  step(walk, depth)

  const id = loose ? referenceOf(value) : parseHandle(value)?.$result

  if (id) {
    found.add(id)
    return
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collect(item, found, walk, depth + 1, loose)
    }
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collect(item, found, walk, depth + 1, loose)
    }
  }
}

/**
 * Every result id the arguments name, once each, in order of appearance:
 * handles, and with `loose` attachments too ({"$result", "name", "type"}).
 */
export function collectHandleIds(
  args: unknown,
  { loose = false }: { loose?: boolean } = {},
): string[] {
  const found = new Set<string>()
  collect(args, found, { nodes: 0 }, 0, loose)

  return [...found]
}

/**
 * Never quotes the id: the message is logged in the clear, and an id the
 * assistant made up or took from another token is its argument, not the
 * log's. The assistant knows which handle it sent.
 */
export function missingResultMessage(): string {
  return "A kept result named in the arguments is not there for this token: it has expired, was kept for another token, or the id is wrong. Call the tool that produced it again."
}

function contentOf(opened: OpenedResult, as: Handle["as"]): string {
  if (opened.kind === "bytes") {
    return as === "text" ? opened.text() : opened.bytes().toString("base64")
  }

  return as === "base64" ? opened.bytes().toString("base64") : opened.text()
}

/**
 * The arguments with every handle replaced by what it stands for. An id the
 * token has no result for is refused by name before anything is sent.
 * `skip` names top-level arguments left alone (the mail tools resolve
 * `attachments` themselves, as bytes).
 */
export async function resolveHandles(
  args: Record<string, unknown>,
  open: ResultOpener,
  { skip = [] }: { skip?: string[] } = {},
): Promise<Record<string, unknown>> {
  const searched = Object.fromEntries(
    Object.entries(args).filter(([key]) => !skip.includes(key)),
  )
  const ids = collectHandleIds(searched)

  if (ids.length === 0) {
    return args
  }

  const opened = new Map<string, OpenedResult>()

  for (const id of ids) {
    const result = await open(id)

    if (!result) {
      throw invalid(missingResultMessage())
    }

    opened.set(id, result)
  }

  let chars = 0
  const { resolvedChars } = resourceLimits()
  const walk: Walk = { nodes: 0 }

  const replace = (value: unknown, depth: number): unknown => {
    step(walk, depth)

    const handle = parseHandle(value)

    if (handle) {
      const content = contentOf(opened.get(handle.$result)!, handle.as)
      chars += content.length

      if (chars > resolvedChars) {
        throw invalid(
          `The kept results in these arguments add up to more than ${resolvedChars.toLocaleString("en")} characters, more than PCP passes on in one call.`,
        )
      }

      return content
    }

    if (Array.isArray(value)) {
      return value.map((item) => replace(item, depth + 1))
    }

    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          replace(item, depth + 1),
        ]),
      )
    }

    return value
  }

  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      skip.includes(key) ? value : replace(value, 0),
    ]),
  )
}

/**
 * `[kept: <id>]`: what PCP shows in place of a kept value it keeps from an
 * assistant (@kaperkunde/mcp keptText), as text inside a string. The id is
 * the first group. Global: use it with replace or matchAll only.
 */
export const KEPT_PLACEHOLDER = /\[kept: ([^\]\r\n]{1,200})\]/g

/** The form a placeholder's value goes back in: its text, else base64. */
function restoredForm(opened: OpenedResult): string {
  return opened.kind === "text" || isTextType(opened.mediaType)
    ? opened.text()
    : opened.bytes().toString("base64")
}

/**
 * The arguments with each `[kept: <id>]` placeholder for one of `ids` put
 * back as the kept value it stands for, inside whatever text it is in
 * (#208): only for a call the owner allowed on PCP's page with these
 * placeholders in front of them (permissions.ts executeCall, the call's
 * `restoreKept`), with the opener of the request's own token, so the
 * value is opened here, in PCP, and never reaches the assistant; the
 * opener notes each pass-only value, which the call's answer is then
 * scrubbed of (kept-masks.ts passOnlyTracker). Keys are left as they are,
 * and so is a placeholder for any other id. An id the token no longer has
 * is refused by name before anything is sent, as a missing handle is.
 */
export async function restoreKeptPlaceholders(
  args: Record<string, unknown>,
  open: ResultOpener,
  ids: string[],
): Promise<Record<string, unknown>> {
  if (ids.length === 0) {
    return args
  }

  const values = new Map<string, string>()

  for (const id of new Set(ids)) {
    const result = await open(id)

    if (!result) {
      throw invalid(missingResultMessage())
    }

    values.set(id, restoredForm(result))
  }

  let chars = 0
  const { resolvedChars } = resourceLimits()
  const walk: Walk = { nodes: 0 }

  const replace = (value: unknown, depth: number): unknown => {
    step(walk, depth)

    if (typeof value === "string") {
      return value.replace(KEPT_PLACEHOLDER, (placeholder, id: string) => {
        const restored = values.get(id)

        if (restored === undefined) {
          return placeholder
        }

        chars += restored.length

        if (chars > resolvedChars) {
          throw invalid(
            `The kept values in these arguments add up to more than ${resolvedChars.toLocaleString("en")} characters, more than PCP passes on in one call.`,
          )
        }

        return restored
      })
    }

    if (Array.isArray(value)) {
      return value.map((item) => replace(item, depth + 1))
    }

    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          replace(item, depth + 1),
        ]),
      )
    }

    return value
  }

  return replace(args, 0) as Record<string, unknown>
}
