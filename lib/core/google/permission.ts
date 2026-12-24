import { linkLastText } from "../owner-link"
import { googleEndpoints } from "./endpoints"
import { askedScopes, GOOGLE_PRODUCTS } from "./products"

/**
 * A Google call refused because PCP's sign-in lacks a scope: told apart from
 * other refusals, and said in plain words with the link to the page where
 * the owner gives it. Pure.
 */

const INSUFFICIENT =
  /\binsufficient (authentication )?scopes?\b|\binsufficient_scope\b|\bACCESS_TOKEN_SCOPE_INSUFFICIENT\b/i

/** Whether Google's words say that the access token lacks a scope. */
export function insufficientScope(text: string): boolean {
  return INSUFFICIENT.test(text)
}

/**
 * What the assistant is told, the link last. Null when connecting again
 * would not help: every scope PCP asks for this product is granted, or
 * Google names scopes and none that is lacking is among them.
 */
export function missingPermission(
  server: { name: string; url: string },
  toolName: string,
  {
    said,
    granted,
    publicUrl,
  }: { said: string; granted: readonly string[]; publicUrl: string },
): string | null {
  const product = GOOGLE_PRODUCTS.find(
    (entry) => googleEndpoints().mcp(entry.id) === server.url,
  )

  if (!product) {
    return null
  }

  const named = said.match(
    /https:\/\/www\.googleapis\.com\/auth\/\w+(?:\.\w+)*/g,
  )
  const missing = askedScopes(product).filter(
    (scope) => !granted.includes(scope) && (!named || named.includes(scope)),
  )

  if (missing.length === 0) {
    return null
  }

  const purpose =
    product.extra && missing.every((s) => product.extra!.scopes.includes(s))
      ? ` to ${product.extra.purpose}`
      : ""
  const names = missing.map((scope) => scope.split("/").at(-1)).join(", ")
  const message = `${toolName} did not run: the owner has not given PCP Google's permission${purpose} (${names}), which ${server.name} needs for it. Its other tools are not affected. The owner gives it at Google from PCP's Google page, opened signed in to PCP. On their next message, whatever it says, try the call again before you send the link again.`

  return publicUrl
    ? `${message}\n\n${linkLastText(`${publicUrl.replace(/\/+$/, "")}/servers/google`, "Allow it at Google in PCP")}`
    : message
}
