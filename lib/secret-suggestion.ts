/**
 * The name a secret picker suggests for a secret typed in on the spot: what
 * the form is for, then what the secret is ("Orq.ai API key"), made free of
 * the owner's other secrets' names. Pure and client-safe: the pickers run it
 * in the browser, and the name is checked again when the secret is saved.
 */

const MAX_NAME = 100

/** The name rules of `validateSecretName`, applied by dropping what breaks them. */
function cleaned(text: string): string {
  return text
    .replace(/[^\p{L}\p{N} ._\-/]+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim()
}

export function suggestSecretName(
  context: string,
  label: string,
  taken: readonly string[],
): string {
  const kind = cleaned(label) || "Secret"
  const base = cleaned(context)
    ? `${cleaned(context)
        .slice(0, MAX_NAME - kind.length - 5)
        .trim()} ${kind}`
    : kind
  const used = new Set(taken.map((name) => name.trim().toLowerCase()))

  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`

    if (!used.has(name.toLowerCase())) {
      return name
    }
  }
}
