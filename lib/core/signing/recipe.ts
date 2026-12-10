import { createHash, createHmac, randomBytes, randomInt } from "node:crypto"

import { PcpError } from "../errors"
import type { BodyHashPart, Recipe, RecipePart, ValuePart } from "./config"

/**
 * A request signed by a recipe (config.ts): the string to sign built from
 * its parts, the HMAC of it under the secret, and the headers the recipe
 * places. Pure: the secret and the key id come in as arguments from
 * upstream.ts, which decrypted them, and nothing here keeps either.
 */

/** What a recipe signs: the request as it will be sent. */
export type SignedRequest = {
  method: string
  url: string
  /** Lower-case names, as buildRequest makes them. */
  headers: Record<string, string>
  body?: string | Uint8Array
}

export type RecipeKeys = {
  keyId: string
  secret: string
  /** The token step's token, prefix included; "" in the token call. */
  token: string
}

export type RecipeMoment = {
  /** Milliseconds since the epoch. */
  now: number
  nonce: string
  /** The token call's body_hash_literal, which replaces every body hash. */
  bodyHashLiteral?: string
}

function bytesOf(body: SignedRequest["body"]): Buffer {
  if (body === undefined) {
    return Buffer.alloc(0)
  }

  return typeof body === "string"
    ? Buffer.from(body, "utf8")
    : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
}

function encode(
  bytes: Buffer,
  encoding: "hex" | "base64",
  upperCase = false,
): string {
  if (encoding === "base64") {
    return bytes.toString("base64")
  }

  const hex = bytes.toString("hex")
  return upperCase ? hex.toUpperCase() : hex
}

/** The query as sent, or its pairs sorted by name, then by value. */
function queryOf(url: URL, order: "sorted" | "as_sent"): string {
  const raw = url.search.replace(/^\?/, "")

  if (order === "as_sent" || raw === "") {
    return raw
  }

  const name = (pair: string) => {
    const key = pair.split("=", 1)[0]!

    try {
      return decodeURIComponent(key.replace(/\+/g, " "))
    } catch {
      return key
    }
  }

  return raw
    .split("&")
    .filter((pair) => pair !== "")
    .sort((a, b) => {
      const byName = name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0
      return byName !== 0 ? byName : a < b ? -1 : a > b ? 1 : 0
    })
    .join("&")
}

function bodyHash(
  part: Pick<BodyHashPart, "algorithm" | "encoding" | "upper_case" | "literal">,
  body: Buffer,
  moment: RecipeMoment,
): string {
  const input =
    moment.bodyHashLiteral !== undefined
      ? Buffer.from(moment.bodyHashLiteral, "utf8")
      : part.literal !== undefined
        ? Buffer.from(part.literal, "utf8")
        : body

  return encode(
    createHash(part.algorithm).update(input).digest(),
    part.encoding,
    part.upper_case,
  )
}

/** The timestamp as the recipe writes it. */
export function timestampText(
  format: Recipe["timestamp"],
  now: number,
): string {
  switch (format ?? "ms") {
    case "ms":
      return String(Math.floor(now))
    case "s":
      return String(Math.floor(now / 1000))
    case "http_date":
      return new Date(now).toUTCString()
    case "iso8601":
      return new Date(now).toISOString()
  }
}

const ALPHANUMERIC =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/** A new nonce, from the system's random source. */
export function newNonce(recipe: Pick<Recipe, "nonce">): string {
  const length = recipe.nonce?.length ?? 16

  if (recipe.nonce?.alphabet === "alphanumeric") {
    return Array.from(
      { length },
      () => ALPHANUMERIC[randomInt(ALPHANUMERIC.length)],
    ).join("")
  }

  return randomBytes(Math.ceil(length / 2))
    .toString("hex")
    .slice(0, length)
}

function hmacKey(
  secret: string,
  encoding: Recipe["signature"]["key_encoding"],
) {
  switch (encoding ?? "utf8") {
    case "utf8":
      return Buffer.from(secret, "utf8")
    case "hex":
      if (!/^(?:[0-9a-fA-F]{2})+$/.test(secret)) {
        throw new PcpError(
          "state",
          "The endpoint's secret is not hex, which its signing recipe reads it as. Check the secret's value.",
        )
      }
      return Buffer.from(secret, "hex")
    case "base64":
      if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(secret)) {
        throw new PcpError(
          "state",
          "The endpoint's secret is not base64, which its signing recipe reads it as. Check the secret's value.",
        )
      }
      return Buffer.from(secret, "base64")
  }
}

function stringPart(
  part: RecipePart,
  request: SignedRequest,
  url: URL,
  body: Buffer,
  keys: RecipeKeys,
  moment: RecipeMoment,
  recipe: Recipe,
): string {
  switch (part.part) {
    case "method":
      return request.method.toUpperCase()
    case "path": {
      const query = part.query ?? "none"
      const text = query === "none" ? "" : queryOf(url, query)
      return text ? `${url.pathname}?${text}` : url.pathname
    }
    case "query":
      return queryOf(url, part.order ?? "as_sent")
    case "body":
      return body.toString("utf8")
    case "body_hash":
      return bodyHash(part, body, moment)
    case "header":
      return request.headers[part.name.toLowerCase()] ?? ""
    case "timestamp":
      return timestampText(recipe.timestamp, moment.now)
    case "nonce":
      return moment.nonce
    case "token":
      return keys.token
    case "key_id":
      return keys.keyId
    case "literal":
      return part.value
  }
}

/** The string a recipe signs for this request. */
export function stringToSign(
  recipe: Recipe,
  request: SignedRequest,
  keys: RecipeKeys,
  moment: RecipeMoment,
): string {
  const url = new URL(request.url)
  const body = bytesOf(request.body)

  return recipe.string_to_sign.parts
    .map((part) => stringPart(part, request, url, body, keys, moment, recipe))
    .join(recipe.string_to_sign.separator ?? "")
}

/** The signature of a string to sign, as the recipe encodes it. */
export function recipeSignature(
  recipe: Recipe,
  secret: string,
  text: string,
): string {
  const algorithm = recipe.signature.algorithm.replace("hmac-", "")

  return encode(
    createHmac(algorithm, hmacKey(secret, recipe.signature.key_encoding))
      .update(text, "utf8")
      .digest(),
    recipe.signature.encoding,
    recipe.signature.upper_case,
  )
}

function valueOf(
  part: ValuePart,
  values: {
    keyId: string
    timestamp: string
    nonce: string
    token: string
    signature: string
  },
  body: Buffer,
  moment: RecipeMoment,
): string {
  switch (part.part) {
    case "key_id":
      return values.keyId
    case "timestamp":
      return values.timestamp
    case "nonce":
      return values.nonce
    case "token":
      return values.token
    case "signature":
      return values.signature
    case "body_hash":
      return bodyHash(part, body, moment)
    case "literal":
      return part.value
  }
}

/**
 * The headers a recipe places on this request, signature included. A
 * header whose value takes the token is left out while there is none (the
 * token call). Throws when a value could not go in a header (a key id with
 * a line break, say), without the value.
 */
export function recipeHeaders(
  recipe: Recipe,
  request: SignedRequest,
  keys: RecipeKeys,
  moment: RecipeMoment,
): Record<string, string> {
  const signature = recipeSignature(
    recipe,
    keys.secret,
    stringToSign(recipe, request, keys, moment),
  )
  const values = {
    keyId: keys.keyId,
    timestamp: timestampText(recipe.timestamp, moment.now),
    nonce: moment.nonce,
    token: keys.token,
    signature,
  }
  const body = bytesOf(request.body)
  const headers: Record<string, string> = {}

  for (const header of recipe.headers) {
    if (keys.token === "" && header.value.some((p) => p.part === "token")) {
      continue
    }

    const value = header.value
      .map((part) => valueOf(part, values, body, moment))
      .join("")

    if (/[^\t\x20-\x7e]/.test(value)) {
      throw new PcpError(
        "state",
        `The ${header.name} header would carry a line break or a character a header cannot: check the endpoint's key id.`,
      )
    }

    headers[header.name] = value
  }

  return headers
}
