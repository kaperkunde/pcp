import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { checkSigning, signingHeaderNames, type Recipe } from "./config"
import { HYXI_SIGNING, TUYA_SIGNING } from "./examples"
import { newNonce, recipeHeaders, stringToSign } from "./recipe"

const hyxi = checkSigning(HYXI_SIGNING)
const tuya = checkSigning(TUYA_SIGNING)

function recipeOf(config: ReturnType<typeof checkSigning>): Recipe {
  if (config.scheme !== "recipe") {
    throw new Error("not a recipe")
  }

  return config.recipe
}

/**
 * HYXi's vectors, worked with HYXi's own scheme outside PCP
 * (hyxi-cloud-api 1.5.6, as hyxi-mcp's tests pin them).
 */
describe("a recipe for HYXi", () => {
  const recipe = recipeOf(hyxi)
  const keys = {
    keyId: "AK_test_0123456789",
    secret: "SK_test_secret_abcdef0123456789",
  }

  it("signs the token call with the literal body hash and no token", () => {
    const headers = recipeHeaders(
      recipe,
      {
        method: "POST",
        url: "https://open.hyxicloud.com/api/authorization/v1/token",
        headers: { "content-type": "application/json" },
        body: '{"grantType":1}',
      },
      { ...keys, token: "" },
      { now: 1765360800000, nonce: "a1b2c3d4", bodyHashLiteral: "grantType:1" },
    )

    expect(headers).toEqual({
      accessKey: "AK_test_0123456789",
      timestamp: "1765360800000",
      nonce: "a1b2c3d4",
      sign: "9NLbRwGHro8MGty+19H/TnivynuMDlrrEz+kvwBeu2YvdGGVGUsOG6JzqTlAjcQr1DYUDjDwajyA0E8ZLXgbyg==",
    })
  })

  it("signs a data call with the token, its query left out", () => {
    const headers = recipeHeaders(
      recipe,
      {
        method: "GET",
        url: "https://open.hyxicloud.com/api/device/v2/queryDeviceData?deviceSn=X1",
        headers: {},
      },
      { ...keys, token: "Bearer eyJhbGciOiJIUzI1NiJ9.test.sig" },
      { now: 1765360800123, nonce: "deadbeef" },
    )

    expect(headers.sign).toBe(
      "uhg2+nKDd1MXLoCnK9ynRokWIqrHHnnNFHBDxXUGm/+CEdYt15TZLuHamTT+pyZj6APpY5Lkb0BRgGqpltVLhg==",
    )
    expect(headers.Authorization).toBe("Bearer eyJhbGciOiJIUzI1NiJ9.test.sig")
  })

  it("hashes the empty string on a data call whatever the body", () => {
    const text = stringToSign(
      recipe,
      {
        method: "POST",
        url: "https://open.hyxicloud.com/api/plant/v1/page",
        headers: {},
        body: '{"pageSize":10}',
      },
      { ...keys, token: "Bearer t" },
      { now: 1, nonce: "00000000" },
    )

    expect(text).toBe(
      `AK_test_0123456789Bearer t100000000/api/plant/v1/page\nPOST\n${createHash("sha512").update("").digest("hex")}\n`,
    )
  })
})

/**
 * Tuya's cloud signature, worked independently of PCP with Python's hmac
 * and hashlib from Tuya's published description.
 */
describe("a recipe for Tuya", () => {
  const recipe = recipeOf(tuya)
  const keys = {
    keyId: "tuya_client_0123",
    secret: "tuya_secret_abcdef0123456789",
  }
  const moment = {
    now: 1700000000000,
    nonce: "0123456789abcdef0123456789abcdef",
  }
  const token = "tuya_access_token_0123456789"

  it("signs the token call without a token or its header", () => {
    const headers = recipeHeaders(
      recipe,
      {
        method: "GET",
        url: "https://openapi.tuyaeu.com/v1.0/token?grant_type=1",
        headers: {},
      },
      { ...keys, token: "" },
      moment,
    )

    expect(headers.sign).toBe(
      "110F54AE22B0D4260D77A1A08B417E65AF40502E2733531D382816F1DCABCEBB",
    )
    expect(headers).not.toHaveProperty("access_token")
    expect(headers.sign_method).toBe("HMAC-SHA256")
  })

  it("signs a GET with its query sorted", () => {
    const headers = recipeHeaders(
      recipe,
      {
        method: "GET",
        url: "https://openapi.tuyaeu.com/v1.0/devices/abc123/status?b=2&a=1",
        headers: {},
      },
      { ...keys, token },
      moment,
    )

    expect(headers.sign).toBe(
      "6D9C18CBB6FD2E86EC1AE5F68E06443326BFA03C9EAF63D96CB8F9B27491596B",
    )
    expect(headers.access_token).toBe(token)
  })

  it("signs a POST over its body's hash", () => {
    const headers = recipeHeaders(
      recipe,
      {
        method: "POST",
        url: "https://openapi.tuyaeu.com/v1.0/devices/abc123/commands",
        headers: { "content-type": "application/json" },
        body: '{"commands":[{"code":"switch_1","value":true}]}',
      },
      { ...keys, token },
      moment,
    )

    expect(headers.sign).toBe(
      "0CCE9C698B8CCCD349082D7E192FE7241E8270B6A54CDFF493A9A9785199FE0C",
    )
  })
})

describe("a recipe's other parts", () => {
  const base: Recipe = {
    string_to_sign: { parts: [{ part: "method" }], separator: "|" },
    signature: { algorithm: "hmac-sha256", encoding: "hex" },
    headers: [{ name: "X-Sign", value: [{ part: "signature" }] }],
  }

  it("joins parts with the separator and reads headers, the query and the body", () => {
    const recipe: Recipe = {
      ...base,
      timestamp: "s",
      string_to_sign: {
        separator: "|",
        parts: [
          { part: "method" },
          { part: "query", order: "sorted" },
          { part: "header", name: "Content-Type" },
          { part: "body" },
          { part: "timestamp" },
          { part: "path", query: "as_sent" },
          { part: "body_hash", algorithm: "md5", encoding: "base64" },
        ],
      },
    }

    expect(
      stringToSign(
        recipe,
        {
          method: "put",
          url: "https://x.example/v1/a?z=1&a=%20",
          headers: { "content-type": "text/plain" },
          body: "hi",
        },
        { keyId: "", secret: "s", token: "" },
        { now: 1_700_000_000_999, nonce: "" },
      ),
    ).toBe(
      `PUT|a=%20&z=1|text/plain|hi|1700000000|/v1/a?z=1&a=%20|${createHash("md5").update("hi").digest("base64")}`,
    )
  })

  it("reads the secret as base64 or hex when told, and refuses one that is not", () => {
    const sign = (key_encoding: "utf8" | "hex" | "base64", secret: string) =>
      recipeHeaders(
        { ...base, signature: { ...base.signature, key_encoding } },
        { method: "GET", url: "https://x.example/", headers: {} },
        { keyId: "", secret, token: "" },
        { now: 0, nonce: "" },
      )["X-Sign"]

    expect(sign("hex", "6869")).toBe(sign("utf8", "hi"))
    expect(sign("base64", "aGk=")).toBe(sign("utf8", "hi"))
    expect(() => sign("hex", "not hex")).toThrow(/not hex/)
  })

  it("refuses a header value with a line break, without the value", () => {
    const recipe: Recipe = {
      ...base,
      headers: [
        { name: "X-Sign", value: [{ part: "signature" }] },
        { name: "X-Key", value: [{ part: "key_id" }] },
      ],
    }

    expect(() =>
      recipeHeaders(
        recipe,
        { method: "GET", url: "https://x.example/", headers: {} },
        { keyId: "line\nbreak", secret: "s", token: "" },
        { now: 0, nonce: "" },
      ),
    ).toThrow(/X-Key header would carry a line break/)
  })

  it("makes a nonce of the length and alphabet asked", () => {
    expect(newNonce({ nonce: { length: 8 } })).toMatch(/^[0-9a-f]{8}$/)
    expect(
      newNonce({ nonce: { length: 33, alphabet: "alphanumeric" } }),
    ).toMatch(/^[0-9A-Za-z]{33}$/)
  })
})

describe("checkSigning", () => {
  const recipe = recipeOf(hyxi)

  it("takes the built-in schemes and the examples", () => {
    expect(
      checkSigning({ scheme: "aws-sigv4", region: "eu-west-1", service: "s3" }),
    ).toEqual({ scheme: "aws-sigv4", region: "eu-west-1", service: "s3" })
    expect(checkSigning({ scheme: "oauth1-hmac-sha1" }).scheme).toBe(
      "oauth1-hmac-sha1",
    )
    expect(signingHeaderNames(hyxi)).toEqual([
      "accessKey",
      "timestamp",
      "nonce",
      "sign",
      "Authorization",
    ])
  })

  const refusals: Array<[string, unknown, RegExp]> = [
    ["an unknown scheme", { scheme: "rsa-sha256" }, /signing configuration/],
    [
      "a field outside the vocabulary",
      { scheme: "recipe", recipe: { ...recipe, script: "x" } },
      /signing configuration/,
    ],
    [
      "an unknown part",
      {
        scheme: "recipe",
        recipe: {
          ...recipe,
          string_to_sign: { parts: [{ part: "env", name: "HOME" }] },
        },
      },
      /signing configuration/,
    ],
    [
      "a header PCP sets",
      {
        scheme: "recipe",
        recipe: {
          ...recipe,
          headers: [
            ...recipe.headers,
            { name: "Host", value: [{ part: "key_id" }] },
          ],
        },
      },
      /places Host/,
    ],
    [
      "a header twice",
      {
        scheme: "recipe",
        recipe: {
          ...recipe,
          headers: [
            ...recipe.headers,
            { name: "SIGN", value: [{ part: "key_id" }] },
          ],
        },
      },
      /twice/,
    ],
    [
      "no signature placed",
      {
        scheme: "recipe",
        recipe: {
          ...recipe,
          headers: [{ name: "accessKey", value: [{ part: "key_id" }] }],
        },
      },
      /signature in none/,
    ],
    [
      "a token without a token step",
      {
        scheme: "recipe",
        recipe: { ...recipe, token: undefined, answers: undefined },
      },
      /no token step/,
    ],
    [
      "a nonce without its length",
      { scheme: "recipe", recipe: { ...recipe, nonce: undefined } },
      /nonce/,
    ],
    [
      "codes without where to find them",
      {
        scheme: "recipe",
        recipe: { ...recipe, answers: { renew_codes: ["A1"] } },
      },
      /code_path/,
    ],
    [
      "a token path that leaves the base URL",
      {
        scheme: "recipe",
        recipe: { ...recipe, token: { ...recipe.token, path: "/a/../b" } },
      },
      /signing configuration/,
    ],
    [
      "a token path with a query",
      {
        scheme: "recipe",
        recipe: { ...recipe, token: { ...recipe.token, path: "/t?x=1" } },
      },
      /signing configuration/,
    ],
    [
      "a token step header the recipe places",
      {
        scheme: "recipe",
        recipe: {
          ...recipe,
          token: {
            ...recipe.token,
            headers: [{ name: "sign", value: "x" }],
          },
        },
      },
      /token step's sign header/,
    ],
    [
      "a nonce longer than the bound",
      { scheme: "recipe", recipe: { ...recipe, nonce: { length: 1000 } } },
      /signing configuration/,
    ],
    [
      "an AWS region with capitals",
      { scheme: "aws-sigv4", region: "EU", service: "s3" },
      /signing configuration/,
    ],
  ]

  for (const [what, value, message] of refusals) {
    it(`refuses ${what}`, () => {
      expect(() => checkSigning(value)).toThrow(message)
    })
  }

  it("refuses one longer than the bound", () => {
    expect(() =>
      checkSigning({
        scheme: "recipe",
        recipe: {
          ...recipe,
          token: { ...recipe.token, body: "x".repeat(20_000) },
        },
      }),
    ).toThrow(/longer than/)
  })
})
