import { MAX_HANDLE_DEPTH, MAX_HANDLE_NODES } from "./result-handles"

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
 */

const PLACEHOLDER = /\[(kept|secret): [^\]\r\n]{1,200}\]/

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
