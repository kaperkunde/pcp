import { z } from "zod"

import { invalid } from "../errors"
import { isBlockedHeader } from "../openapi/headers"
import {
  DEFAULT_REFRESH_EARLY_S,
  DEFAULT_TOKEN_LIFETIME_S,
  MAX_ANSWER_CODE_CHARS,
  MAX_ANSWER_CODES,
  MAX_AWS_NAME_CHARS,
  MAX_HEADER_NAME_CHARS,
  MAX_HEADER_VALUE_PARTS,
  MAX_JSON_PATH_SEGMENT_CHARS,
  MAX_JSON_PATH_SEGMENTS,
  MAX_LITERAL_CHARS,
  MAX_NONCE_LENGTH,
  MAX_REALM_CHARS,
  MAX_RECIPE_HEADERS,
  MAX_RECIPE_PARTS,
  MAX_REFRESH_EARLY_S,
  MAX_RENEW_STATUSES,
  MAX_SIGNING_CHARS,
  MAX_TOKEN_BODY_CHARS,
  MAX_TOKEN_HEADERS,
  MAX_TOKEN_LIFETIME_S,
  MAX_TOKEN_PATH_CHARS,
  MAX_TOKEN_QUERY,
  MIN_NONCE_LENGTH,
  MIN_TOKEN_LIFETIME_S,
} from "./limits"

/**
 * How an API endpoint with signed requests signs them (#228): one of the
 * built-in schemes for a standard (AWS Signature V4, OAuth 1.0a with
 * HMAC-SHA1), or a recipe for the family of token-and-nonce schemes Tuya's
 * cloud made common (HYXi, Tuya, the exchanges' HMAC headers, Solis).
 *
 * This is part of the endpoint's shared definition (definitions.ts), copied
 * on every instance with its schema, and it never holds a secret: the key
 * id and the secret (and OAuth 1.0a's token, AWS's session token) are the
 * owner's secrets, chosen per instance, decrypted and used only in
 * upstream.ts. A recipe is a closed shape over a fixed vocabulary of parts,
 * so what it can make PCP send is what this file lets it say, and nothing
 * in it runs: no code, no template beyond the parts below.
 */

const literalText = z
  .string()
  .max(MAX_LITERAL_CHARS)
  .refine((value) => !/[\u0000\u007f]/.test(value), "no NUL or DEL")

const hashAlgorithm = z.enum(["md5", "sha1", "sha256", "sha512"])
const encoding = z.enum(["hex", "base64"])

/** One part of the string to sign. */
const stringPart = z.discriminatedUnion("part", [
  /** The request's method, upper case. */
  z.strictObject({ part: z.literal("method") }),
  /**
   * The URL's path, as sent (percent-encoded), with the base URL's own path;
   * with `query`, a "?" and the query after it when there is one.
   */
  z.strictObject({
    part: z.literal("path"),
    query: z.enum(["none", "sorted", "as_sent"]).optional(),
  }),
  /** The query without its "?", as sent or sorted by name. */
  z.strictObject({
    part: z.literal("query"),
    order: z.enum(["sorted", "as_sent"]).optional(),
  }),
  /** The body as text; empty without one. */
  z.strictObject({ part: z.literal("body") }),
  /**
   * A hash of the body, or of `literal` instead (HYXi hashes "" on every
   * data call, whatever it sends), in hex or base64.
   */
  z.strictObject({
    part: z.literal("body_hash"),
    algorithm: hashAlgorithm,
    encoding,
    upper_case: z.boolean().optional(),
    literal: literalText.optional(),
  }),
  /** A header's value as the request carries it; empty when it has none. */
  z.strictObject({
    part: z.literal("header"),
    name: z.string().min(1).max(MAX_HEADER_NAME_CHARS),
  }),
  z.strictObject({ part: z.literal("timestamp") }),
  z.strictObject({ part: z.literal("nonce") }),
  /** The token of the token step; empty in the token call itself. */
  z.strictObject({ part: z.literal("token") }),
  /** The key id, one of the owner's secrets. */
  z.strictObject({ part: z.literal("key_id") }),
  z.strictObject({ part: z.literal("literal"), value: literalText }),
])

/** One part of a header's value. */
const valuePart = z.discriminatedUnion("part", [
  z.strictObject({ part: z.literal("key_id") }),
  z.strictObject({ part: z.literal("timestamp") }),
  z.strictObject({ part: z.literal("nonce") }),
  z.strictObject({ part: z.literal("token") }),
  z.strictObject({ part: z.literal("signature") }),
  z.strictObject({
    part: z.literal("body_hash"),
    algorithm: hashAlgorithm,
    encoding,
    upper_case: z.boolean().optional(),
    literal: literalText.optional(),
  }),
  z.strictObject({ part: z.literal("literal"), value: literalText }),
])

const headerName = z.string().min(1).max(MAX_HEADER_NAME_CHARS)

/** A path into a JSON answer: "data.access_token". */
const jsonPath = z
  .string()
  .min(1)
  .max(MAX_JSON_PATH_SEGMENTS * (MAX_JSON_PATH_SEGMENT_CHARS + 1))
  .refine(
    (value) =>
      value.split(".").length <= MAX_JSON_PATH_SEGMENTS &&
      value
        .split(".")
        .every((segment) =>
          new RegExp(`^[A-Za-z0-9_-]{1,${MAX_JSON_PATH_SEGMENT_CHARS}}$`).test(
            segment,
          ),
        ),
    `a path into the answer, like "data.access_token": at most ${MAX_JSON_PATH_SEGMENTS} names of letters, digits, _ and -, joined by dots`,
  )

const answerCode = z
  .string()
  .min(1)
  .max(MAX_ANSWER_CODE_CHARS)
  .regex(/^[A-Za-z0-9_.-]+$/, "letters, digits, _, . and -")

const tokenStep = z.strictObject({
  method: z.enum(["GET", "POST"]),
  /** Under the base URL, as an operation's path is. */
  path: z
    .string()
    .min(1)
    .max(MAX_TOKEN_PATH_CHARS)
    .regex(
      /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/,
      'a path under the base URL, starting with "/", without a query',
    )
    .refine(
      (value) => !value.split("/").some((seg) => seg === "." || seg === ".."),
      'no "." or ".." segment',
    ),
  query: z
    .record(z.string().min(1).max(100), literalText)
    .refine(
      (value) => Object.keys(value).length <= MAX_TOKEN_QUERY,
      `at most ${MAX_TOKEN_QUERY} parameters`,
    )
    .optional(),
  /** Sent as it is, e.g. {"grantType":1}. */
  body: z.string().max(MAX_TOKEN_BODY_CHARS).optional(),
  content_type: z
    .string()
    .max(100)
    .regex(/^[\w.+-]+\/[\w.+-]+(;\s*[\w-]+=[\w.-]+)?$/, "a media type")
    .optional(),
  /** Fixed headers of the token call alone, e.g. sign-headers: grantType. */
  headers: z
    .array(z.strictObject({ name: headerName, value: literalText }))
    .max(MAX_TOKEN_HEADERS)
    .optional(),
  /**
   * What a body_hash part hashes in the token call, in place of the body or
   * its own literal: HYXi's "grantType:1".
   */
  body_hash_literal: literalText.optional(),
  token_path: jsonPath,
  /** Put before the token unless it starts with it already: "Bearer ". */
  token_prefix: literalText.optional(),
  lifetime_path: jsonPath.optional(),
  lifetime_unit: z.enum(["s", "ms"]).optional(),
  /** The lifetime when the answer gives none. */
  lifetime_s: z
    .number()
    .int()
    .min(MIN_TOKEN_LIFETIME_S)
    .max(MAX_TOKEN_LIFETIME_S)
    .optional(),
  refresh_early_s: z.number().int().min(0).max(MAX_REFRESH_EARLY_S).optional(),
})

const answers = z.strictObject({
  /** Where the API's own result code is in a JSON answer: "code". */
  code_path: jsonPath.optional(),
  /** Codes that mean the token is no good: get a new one, send once more. */
  renew_codes: z.array(answerCode).max(MAX_ANSWER_CODES).optional(),
  /** HTTP statuses that mean the same. */
  renew_statuses: z
    .array(z.number().int().min(400).max(599))
    .max(MAX_RENEW_STATUSES)
    .optional(),
  /** Codes that mean the request's time is too far from the API's. */
  clock_codes: z.array(answerCode).max(MAX_ANSWER_CODES).optional(),
})

const recipeSchema = z.strictObject({
  string_to_sign: z.strictObject({
    parts: z.array(stringPart).min(1).max(MAX_RECIPE_PARTS),
    separator: literalText.optional(),
  }),
  signature: z.strictObject({
    algorithm: z.enum(["hmac-sha1", "hmac-sha256", "hmac-sha512"]),
    encoding,
    upper_case: z.boolean().optional(),
    /** How the secret is read into the HMAC key. */
    key_encoding: z.enum(["utf8", "base64", "hex"]).optional(),
  }),
  timestamp: z.enum(["ms", "s", "http_date", "iso8601"]).optional(),
  nonce: z
    .strictObject({
      length: z.number().int().min(MIN_NONCE_LENGTH).max(MAX_NONCE_LENGTH),
      alphabet: z.enum(["hex", "alphanumeric"]).optional(),
    })
    .optional(),
  headers: z
    .array(
      z.strictObject({
        name: headerName,
        value: z.array(valuePart).min(1).max(MAX_HEADER_VALUE_PARTS),
      }),
    )
    .min(1)
    .max(MAX_RECIPE_HEADERS),
  token: tokenStep.optional(),
  answers: answers.optional(),
})

const awsName = z
  .string()
  .min(1)
  .max(MAX_AWS_NAME_CHARS)
  .regex(/^[a-z0-9-]+$/, "lower-case letters, digits and dashes")

const signingSchema = z.discriminatedUnion("scheme", [
  z.strictObject({
    scheme: z.literal("aws-sigv4"),
    region: awsName,
    service: awsName,
  }),
  z.strictObject({
    scheme: z.literal("oauth1-hmac-sha1"),
    realm: z
      .string()
      .max(MAX_REALM_CHARS)
      .regex(/^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/, "printable, no quote")
      .optional(),
  }),
  z.strictObject({ scheme: z.literal("recipe"), recipe: recipeSchema }),
])

export type SigningConfig = z.output<typeof signingSchema>
export type SigningScheme = SigningConfig["scheme"]
export type Recipe = z.output<typeof recipeSchema>
export type RecipePart = Recipe["string_to_sign"]["parts"][number]
export type ValuePart = Recipe["headers"][number]["value"][number]
export type TokenStep = NonNullable<Recipe["token"]>
export type BodyHashPart = Extract<RecipePart, { part: "body_hash" }>

/**
 * The recipe's vocabulary in words, for register_server's description: the
 * whole of what a recipe may say.
 */
export const SIGNING_RECIPE_WORDS =
  'For recipe: a JSON object, checked against a closed vocabulary (nothing runs). string_to_sign: {parts: [...], separator?}, each part one of {part: "method"}, {part: "path", query?: "none"|"sorted"|"as_sent"}, {part: "query", order?: "sorted"|"as_sent"}, {part: "body"}, {part: "body_hash", algorithm: "md5"|"sha1"|"sha256"|"sha512", encoding: "hex"|"base64", upper_case?, literal?: text hashed instead of the body}, {part: "header", name}, {part: "timestamp"}, {part: "nonce"}, {part: "token"}, {part: "key_id"}, {part: "literal", value} (use a literal "\n" for line breaks). signature: {algorithm: "hmac-sha1"|"hmac-sha256"|"hmac-sha512", encoding: "hex"|"base64", upper_case?, key_encoding?: "utf8"|"base64"|"hex"}. timestamp?: "ms"|"s"|"http_date"|"iso8601". nonce?: {length: 8-64, alphabet?: "hex"|"alphanumeric"}. headers: [{name, value: [parts: key_id, timestamp, nonce, token, signature, body_hash, literal]}], one carrying the signature; a header taking the token is left off the token call. token?: {method: "GET"|"POST", path (under the base URL), query?, body?, content_type?, headers?: [{name, value}], body_hash_literal? (hashed in the token call instead of the body), token_path: "data.access_token", token_prefix?: "Bearer ", lifetime_path?, lifetime_unit?: "s"|"ms", lifetime_s?, refresh_early_s?}: PCP gets the token itself, keeps it in memory and signs it in as the token part. answers?: {code_path: "code", renew_codes?: codes meaning a new token is needed, renew_statuses?, clock_codes?: codes meaning the clock is off}.'

export const SIGNING_SCHEMES: readonly SigningScheme[] = [
  "recipe",
  "aws-sigv4",
  "oauth1-hmac-sha1",
]

/** A header a recipe may place: not one PCP sets, a proxy or a browser does. */
function placeable(name: string): boolean {
  return name.toLowerCase() === "authorization" || !isBlockedHeader(name)
}

function issueText(error: z.ZodError): string {
  const issue = error.issues[0]!
  const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : ""
  return `${issue.message}${at}`
}

/**
 * A signing configuration as given (an assistant's proposal, the owner's
 * form, a linked repository's document, a stored row), checked through:
 * the closed shape, each header placeable, a token part only with a token
 * step, the answer codes only with where to find them. Throws a
 * validation error that says what is wrong.
 */
export function checkSigning(value: unknown): SigningConfig {
  let text: string

  try {
    text = JSON.stringify(value) ?? ""
  } catch {
    throw invalid("The signing configuration is not JSON.")
  }

  if (text.length > MAX_SIGNING_CHARS) {
    throw invalid(
      `The signing configuration is longer than ${MAX_SIGNING_CHARS} characters.`,
    )
  }

  const parsed = signingSchema.safeParse(value)

  if (!parsed.success) {
    throw invalid(`The signing configuration: ${issueText(parsed.error)}.`)
  }

  const config = parsed.data

  if (config.scheme !== "recipe") {
    return config
  }

  const recipe = config.recipe
  const names = new Set<string>()

  for (const header of recipe.headers) {
    if (!placeable(header.name)) {
      throw invalid(
        `The recipe places ${header.name}, a header PCP sets itself or never sends.`,
      )
    }

    if (names.has(header.name.toLowerCase())) {
      throw invalid(`The recipe places ${header.name} twice.`)
    }

    names.add(header.name.toLowerCase())
  }

  for (const header of recipe.token?.headers ?? []) {
    if (!placeable(header.name) || names.has(header.name.toLowerCase())) {
      throw invalid(
        `The token step's ${header.name} header is one PCP sets, or one the recipe places already.`,
      )
    }
  }

  if (
    !recipe.headers.some((header) =>
      header.value.some((part) => part.part === "signature"),
    )
  ) {
    throw invalid("The recipe places the signature in none of its headers.")
  }

  const usesToken =
    recipe.string_to_sign.parts.some((part) => part.part === "token") ||
    recipe.headers.some((header) =>
      header.value.some((part) => part.part === "token"),
    )

  if (usesToken && !recipe.token) {
    throw invalid(
      "The recipe signs or sends a token but has no token step to get one.",
    )
  }

  const usesNonce =
    recipe.string_to_sign.parts.some((part) => part.part === "nonce") ||
    recipe.headers.some((header) =>
      header.value.some((part) => part.part === "nonce"),
    )

  if (usesNonce && !recipe.nonce) {
    throw invalid("The recipe uses a nonce: say its length in nonce.")
  }

  const codes = recipe.answers
  if (
    codes &&
    !codes.code_path &&
    ((codes.renew_codes?.length ?? 0) > 0 ||
      (codes.clock_codes?.length ?? 0) > 0)
  ) {
    throw invalid(
      "The recipe names answer codes: say where an answer carries its code, in answers.code_path.",
    )
  }

  if (
    !recipe.token &&
    ((codes?.renew_codes?.length ?? 0) > 0 ||
      (codes?.renew_statuses?.length ?? 0) > 0)
  ) {
    throw invalid(
      "renew_codes and renew_statuses ask for a new token: they need a token step.",
    )
  }

  return config
}

/**
 * The headers a signed request's credential goes in, which no argument may
 * set (generateEndpointTools' blockedHeaders).
 */
export function signingHeaderNames(config: SigningConfig | null): string[] {
  if (!config) {
    return ["Authorization"]
  }

  switch (config.scheme) {
    case "aws-sigv4":
      return [
        "Authorization",
        "X-Amz-Date",
        "X-Amz-Content-Sha256",
        "X-Amz-Security-Token",
      ]
    case "oauth1-hmac-sha1":
      return ["Authorization"]
    case "recipe":
      return config.recipe.headers.map((header) => header.name)
  }
}

/** The token step's lifetime and refresh, with their defaults filled in. */
export function tokenTiming(step: TokenStep): {
  lifetimeS: number
  refreshEarlyS: number
} {
  return {
    lifetimeS: step.lifetime_s ?? DEFAULT_TOKEN_LIFETIME_S,
    refreshEarlyS: step.refresh_early_s ?? DEFAULT_REFRESH_EARLY_S,
  }
}

/** The scheme in words, for the owner's pages and the permission page. */
export function schemeWords(config: SigningConfig): string {
  switch (config.scheme) {
    case "aws-sigv4":
      return `AWS Signature Version 4 (region ${config.region}, service ${config.service})`
    case "oauth1-hmac-sha1":
      return "OAuth 1.0a, HMAC-SHA1"
    case "recipe":
      return `a signing recipe (${config.recipe.signature.algorithm.toUpperCase()}${config.recipe.token ? `, with a token from ${config.recipe.token.method} ${config.recipe.token.path}` : ""})`
  }
}

/** The configuration as the owner reads it in full: indented JSON. */
export function signingText(config: SigningConfig): string {
  return JSON.stringify(config, null, 2)
}

/** Whether a scheme takes a token beside the key id and the secret. */
export function tokenRoles(
  config: SigningConfig | null,
): Array<"token" | "token_secret"> {
  switch (config?.scheme) {
    case "aws-sigv4":
      return ["token"]
    case "oauth1-hmac-sha1":
      return ["token", "token_secret"]
    default:
      return []
  }
}
