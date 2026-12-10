import { createHmac, randomBytes } from "node:crypto"

/**
 * OAuth 1.0a request signing with HMAC-SHA1 (RFC 5849, sections 3.1 to
 * 3.5.1): the signature base string from the method, the base string URI
 * and the request's parameters (the query, a form body, the oauth_*
 * protocol parameters), the HMAC-SHA1 of it under the client secret and the
 * token secret, and the Authorization header that carries them.
 *
 * Only signing with credentials the owner already holds (a consumer key and
 * secret, and an optional token and token secret, all their secrets): no
 * part of the three-legged flow that obtains a token (RFC 5849 section 2)
 * is here. Pure: the keys come in as arguments from upstream.ts.
 */

/** RFC 5849 3.6: unreserved characters stay, everything else %XX. */
export function percentEncode(text: string): string {
  return Array.from(Buffer.from(text, "utf8"))
    .map((byte) => {
      const char = String.fromCharCode(byte)
      return /[A-Za-z0-9\-._~]/.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
    })
    .join("")
}

/** application/x-www-form-urlencoded pairs ("+" is a space). */
function formPairs(text: string): Array<[string, string]> {
  const decode = (part: string) => {
    const spaced = part.replace(/\+/g, " ")
    try {
      return decodeURIComponent(spaced)
    } catch {
      return spaced
    }
  }

  return text
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const at = pair.indexOf("=")
      return at === -1
        ? [decode(pair), ""]
        : [decode(pair.slice(0, at)), decode(pair.slice(at + 1))]
    })
}

/** RFC 5849 3.4.1.2: scheme and host lower case, a default port left out. */
export function baseStringUri(url: URL): string {
  const scheme = url.protocol.replace(/:$/, "").toLowerCase()
  const port =
    url.port &&
    !(
      (scheme === "http" && url.port === "80") ||
      (scheme === "https" && url.port === "443")
    )
      ? `:${url.port}`
      : ""

  return `${scheme}://${url.hostname.toLowerCase()}${port}${url.pathname || "/"}`
}

export type OAuth1Input = {
  method: string
  url: string
  /** The body as sent; its parameters count only for a form body. */
  body?: string
  contentType?: string
  consumerKey: string
  consumerSecret: string
  /** The token and its secret; empty when the request is signed without. */
  token: string
  tokenSecret: string
  timestamp: string
  nonce: string
  realm?: string
  /** Whether oauth_version="1.0" goes in (optional in RFC 5849). */
  version?: boolean
}

export type OAuth1Result = {
  baseString: string
  signature: string
  authorization: string
}

export function signOAuth1(input: OAuth1Input): OAuth1Result {
  const url = new URL(input.url)
  const protocol: Array<[string, string]> = [
    ["oauth_consumer_key", input.consumerKey],
    ...(input.token ? [["oauth_token", input.token] as [string, string]] : []),
    ["oauth_signature_method", "HMAC-SHA1"],
    ["oauth_timestamp", input.timestamp],
    ["oauth_nonce", input.nonce],
    ...(input.version ? [["oauth_version", "1.0"] as [string, string]] : []),
  ]
  const form =
    input.body !== undefined &&
    (input.contentType ?? "").split(";")[0]!.trim().toLowerCase() ===
      "application/x-www-form-urlencoded"
      ? formPairs(input.body)
      : []
  const normalized = [
    ...formPairs(url.search.replace(/^\?/, "")),
    ...form,
    ...protocol,
  ]
    .map(([name, value]) => [percentEncode(name), percentEncode(value)])
    .sort(([a, x], [b, y]) =>
      a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : x! > y! ? 1 : 0,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join("&")
  const baseString = [
    input.method.toUpperCase(),
    percentEncode(baseStringUri(url)),
    percentEncode(normalized),
  ].join("&")
  const key = `${percentEncode(input.consumerSecret)}&${percentEncode(input.tokenSecret)}`
  const signature = createHmac("sha1", key)
    .update(baseString, "utf8")
    .digest("base64")
  const fields = [
    ...(input.realm !== undefined ? [`realm="${input.realm}"`] : []),
    ...[...protocol, ["oauth_signature", signature]].map(
      ([name, value]) => `${percentEncode(name!)}="${percentEncode(value!)}"`,
    ),
  ]

  return { baseString, signature, authorization: `OAuth ${fields.join(", ")}` }
}

/** A nonce for one request: 16 random bytes, hex. */
export function oauthNonce(): string {
  return randomBytes(16).toString("hex")
}
