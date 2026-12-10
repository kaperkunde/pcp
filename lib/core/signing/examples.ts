import type { SigningConfig } from "./config"

/**
 * Two recipes as an owner or an assistant would write them (#228): HYXi's
 * cloud (as HYXi's own Python client signs, hyxi-cloud-api 1.5.6) and
 * Tuya's cloud API. The tests sign their published or independently
 * worked vectors with them, the e2e fake checks HYXi's, and the docs quote
 * them. Nothing here is a vendor rule of PCP's: they are data, the same as
 * a recipe the owner pastes.
 */

/** HYXi codes that mean the token is no good (A000006 is the clock). */
const HYXI_RENEW_CODES = [
  "A000001",
  "A000002",
  "A000003",
  "A000004",
  "A000005",
  "A000007",
  "A000008",
  "A000009",
  "A000010",
  "A000011",
  "C000006",
]

export const HYXI_SIGNING = {
  scheme: "recipe",
  recipe: {
    string_to_sign: {
      parts: [
        { part: "key_id" },
        { part: "token" },
        { part: "timestamp" },
        { part: "nonce" },
        { part: "path" },
        { part: "literal", value: "\n" },
        { part: "method" },
        { part: "literal", value: "\n" },
        // HYXi hashes "" on every data call, whatever the body.
        {
          part: "body_hash",
          algorithm: "sha512",
          encoding: "hex",
          literal: "",
        },
        { part: "literal", value: "\n" },
      ],
    },
    signature: { algorithm: "hmac-sha512", encoding: "base64" },
    timestamp: "ms",
    nonce: { length: 8 },
    headers: [
      { name: "accessKey", value: [{ part: "key_id" }] },
      { name: "timestamp", value: [{ part: "timestamp" }] },
      { name: "nonce", value: [{ part: "nonce" }] },
      { name: "sign", value: [{ part: "signature" }] },
      { name: "Authorization", value: [{ part: "token" }] },
    ],
    token: {
      method: "POST",
      path: "/api/authorization/v1/token",
      body: '{"grantType":1}',
      headers: [{ name: "sign-headers", value: "grantType" }],
      body_hash_literal: "grantType:1",
      token_path: "data.access_token",
      token_prefix: "Bearer ",
      lifetime_path: "data.expires_in",
      lifetime_s: 6600,
      refresh_early_s: 300,
    },
    answers: {
      code_path: "code",
      renew_codes: HYXI_RENEW_CODES,
      clock_codes: ["A000006"],
    },
  },
} satisfies SigningConfig

export const TUYA_SIGNING = {
  scheme: "recipe",
  recipe: {
    string_to_sign: {
      parts: [
        { part: "key_id" },
        { part: "token" },
        { part: "timestamp" },
        { part: "nonce" },
        { part: "method" },
        { part: "literal", value: "\n" },
        { part: "body_hash", algorithm: "sha256", encoding: "hex" },
        // No Signature-Headers: an empty line for them.
        { part: "literal", value: "\n\n" },
        { part: "path", query: "sorted" },
      ],
    },
    signature: { algorithm: "hmac-sha256", encoding: "hex", upper_case: true },
    timestamp: "ms",
    nonce: { length: 32 },
    headers: [
      { name: "client_id", value: [{ part: "key_id" }] },
      { name: "access_token", value: [{ part: "token" }] },
      { name: "t", value: [{ part: "timestamp" }] },
      { name: "nonce", value: [{ part: "nonce" }] },
      { name: "sign", value: [{ part: "signature" }] },
      {
        name: "sign_method",
        value: [{ part: "literal", value: "HMAC-SHA256" }],
      },
    ],
    token: {
      method: "GET",
      path: "/v1.0/token",
      query: { grant_type: "1" },
      token_path: "result.access_token",
      lifetime_path: "result.expire_time",
    },
    answers: {
      code_path: "code",
      renew_codes: ["1010", "1011"],
      clock_codes: ["1013"],
    },
  },
} satisfies SigningConfig
