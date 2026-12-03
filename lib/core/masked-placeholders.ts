import {
  KEPT_PLACEHOLDER,
  MAX_HANDLE_DEPTH,
  MAX_HANDLE_NODES,
} from "./result-handles"

/**
 * What PCP shows in place of a value kept from an assistant: [kept: <id>]
 * for a pass-only kept result (kept-masks.ts), [kept: <path>] beside a
 * kept part, and [secret: <name>] for a secret the browser typed
 * (browser/held.ts). A placeholder is not the value: a Write or
 * Destructive call whose arguments hold one would write the placeholder
 * where the value was (#206: a program read a page with masked words,
 * changed it and wrote it back), so it is refused before anything runs or
 * the owner is asked (call-arguments.ts, and PCP's own tools in the
 * gateway). A handle ({"$result": id}) is an object, never this text, and
 * passes.
 *
 * The one exception (#208): where every placeholder is [kept: <id>] in a
 * value (not a key) and names a live kept result of the calling token, the
 * call is not refused but asks the owner, who may allow it once with the
 * values put back (permissions.ts `restoreKept`,
 * result-handles.ts restoreKeptPlaceholders). A [secret: …], a
 * placeholder in a key, a path ([kept: body.token]) and an id that is
 * unknown, expired or another token's are refused as before.
 */

/** The most kept values one call may ask the owner to put back. */
export const MAX_RESTORED_VALUES = 20

const PLACEHOLDER = /\[(kept|secret): [^\]\r\n]{1,200}\]/
const PLACEHOLDERS = new RegExp(PLACEHOLDER.source, "g")

/**
 * The first placeholder in a call's arguments (any string, keys too, at
 * any depth up to the handles' bounds), or null when there is none.
 */
export function placeholderIn(args: unknown): string | null {
  let nodes = 0

  const visit = (value: unknown, depth: number): string | null => {
    nodes += 1

    if (nodes > MAX_HANDLE_NODES || depth > MAX_HANDLE_DEPTH) {
      return null
    }

    if (typeof value === "string") {
      return PLACEHOLDER.exec(value)?.[0] ?? null
    }

    if (typeof value !== "object" || value === null) {
      return null
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1)
        if (found) return found
      }

      return null
    }

    for (const [key, item] of Object.entries(value)) {
      const found = PLACEHOLDER.exec(key)?.[0] ?? visit(item, depth + 1) ?? null
      if (found) return found
    }

    return null
  }

  return visit(args, 0)
}

/**
 * Every placeholder in a call's arguments, as far as `placeholderIn` looks:
 * the ids of the [kept: <id>] ones in values, once each in order, which
 * PCP may put back with the owner's yes (#208), and the first one it never
 * puts back (a [secret: …], or any placeholder in a key), or null.
 */
export function placeholdersIn(args: unknown): {
  kept: string[]
  other: string | null
} {
  const kept = new Set<string>()
  let other: string | null = null
  let nodes = 0

  const visit = (value: unknown, depth: number): void => {
    nodes += 1

    if (other || nodes > MAX_HANDLE_NODES || depth > MAX_HANDLE_DEPTH) {
      return
    }

    if (typeof value === "string") {
      const first = PLACEHOLDER.exec(value)?.[0]

      if (!first) {
        return
      }

      for (const match of value.matchAll(PLACEHOLDERS)) {
        if (match[0].startsWith("[secret:")) {
          other = match[0]
          return
        }
      }

      for (const match of value.matchAll(KEPT_PLACEHOLDER)) {
        kept.add(match[1]!)
      }

      return
    }

    if (typeof value !== "object" || value === null) {
      return
    }

    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }

    for (const [key, item] of Object.entries(value)) {
      const inKey = PLACEHOLDER.exec(key)?.[0]

      if (inKey) {
        other = inKey
        return
      }

      visit(item, depth + 1)
    }
  }

  visit(args, 0)

  return { kept: [...kept], other }
}

/** The refusal of a call (`target`, server/tool) whose arguments hold one. */
export function placeholderRefusal(
  target: string,
  placeholder: string,
): string {
  const secret = placeholder.startsWith("[secret:")

  return [
    `${target} was not called: its arguments hold ${placeholder}, a placeholder PCP showed you in place of a value kept from you, not the value itself. Writing it would put the placeholder text where the value was.`,
    secret
      ? `To type that secret, pass {"$secret": "<name>"} as the browser's type text.`
      : `Where a whole argument is the kept value, pass its handle, {"$result": "<id>"}, instead. Otherwise read the text again and change only what holds no placeholder, or leave the call to the owner.`,
  ].join(" ")
}
