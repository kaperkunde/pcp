import { generateKeyPairSync, type KeyObject } from "node:crypto"
import type { ServerResponse } from "node:http"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createEndpoint,
  updateEndpoint,
  type EndpointInput,
} from "../endpoints"
import { startTestApi, type Recorded, type TestApi } from "../openapi/test-api"
import { createSecret } from "../secrets"
import { getServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { throttleOf } from "../throttle-signal"
import { callServerTool } from "../upstream"
import { setupVault } from "../vault"
import { checkJwtValues, checkSigning } from "./config"
import { readJwt } from "./fake-signed-api"
import { storedJwtValues } from "./rows"
import { forgetAllTokens } from "./token"

const PUBLIC = { publicUrl: "http://localhost:3000" }
const apple = generateKeyPairSync("ec", { namedCurve: "P-256" })
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = (key: KeyObject) =>
  key.export({ type: "pkcs8", format: "pem" }).toString()

let cleanup: () => Promise<void>
let ctx: Awaited<ReturnType<typeof setupVault>>
let api: TestApi
/** Answers a POST: the token addresses. */
let onPost: (request: Recorded, res: ServerResponse) => void
/** The API's next answers to a GET; 200 once they are used up. */
let statuses: number[]

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  statuses = []
  onPost = (_, res) => res.end()
  api = await startTestApi((request, res) => {
    res.setHeader("content-type", "application/json")

    if (request.method === "POST") {
      return onPost(request, res)
    }

    res.statusCode = statuses.shift() ?? 200
    // An API that repeats what it was sent.
    res.end(JSON.stringify({ apps: [], got: request.headers.authorization }))
  })
})

afterEach(async () => {
  forgetAllTokens()
  await api.close()
  await cleanup()
})

async function add(
  privateKey: string,
  jwt: Record<string, unknown>,
  jwtValues: EndpointInput["jwtValues"],
  overrides: Partial<EndpointInput> = {},
) {
  const key = await createSecret(ctx, { name: "Key", value: privateKey })
  const input: EndpointInput = {
    name: "Apps",
    specSource: "upload",
    specText: JSON.stringify({
      openapi: "3.0.1",
      info: { title: "Apps", version: "1" },
      paths: {
        "/v1/apps": {
          get: { operationId: "listApps", responses: { "200": {} } },
        },
      },
    }),
    baseUrl: api.origin,
    readOnly: true,
    authType: "signed",
    signing: { scheme: "jwt", jwt },
    jwtValues,
    authSecretId: key.id,
    ...overrides,
  }
  const { id } = await createEndpoint(ctx, input)

  return { id, input }
}

const list = async (id: string) =>
  callServerTool(ctx, await getServer(ctx, id), "listApps", {}, PUBLIC)

const sent = (method: string) =>
  api.requests.filter((request) => request.method === method)

describe("an endpoint that signs in with a JWT", () => {
  it("lists the apps with App Store Connect's token, the same one for every call, and hides it and the key", async () => {
    const privateKey = pem(apple.privateKey)
    const { id } = await add(
      privateKey,
      { preset: "app-store-connect" },
      { keyId: "2X9R4HXF34", issuer: "57246542-96fe-1a63-e053-0824d011072a" },
    )

    const first = await list(id)
    await list(id)

    const [one, two] = sent("GET").map((call) => call.headers.authorization)
    expect(first.isError).toBeFalsy()
    expect(two).toBe(one)

    const { header, claims } = readJwt(one, apple.publicKey)!
    expect(header).toEqual({ alg: "ES256", typ: "JWT", kid: "2X9R4HXF34" })
    expect(claims).toMatchObject({
      iss: "57246542-96fe-1a63-e053-0824d011072a",
      aud: "appstoreconnect-v1",
    })
    // Apple refuses one that lives longer than twenty minutes.
    expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(1200)

    const text = JSON.stringify(first)
    expect(text).not.toContain(one!.replace("Bearer ", ""))
    expect(text).toContain("[redacted]")
  })

  it("makes a new token when the API answers 401, once, and then says the credentials were refused", async () => {
    const { id } = await add(
      pem(apple.privateKey),
      { preset: "app-store-connect" },
      { keyId: "K" },
    )
    statuses = [401]
    expect((await list(id)).isError).toBeFalsy()
    expect(sent("GET")).toHaveLength(2)
    expect(
      readJwt(sent("GET")[0]!.headers.authorization, apple.publicKey)!.claims
        .sub,
    ).toBe("user")

    statuses = [401, 401]
    expect((await list(id)).isError).toBe(true)
    expect(sent("GET")).toHaveLength(4)
    expect((await getServer(ctx, id)).status).toBe("auth_required")
  })

  it("exchanges the JWT for an access token first (RFC 7523) and keeps that", async () => {
    onPost = (_, res) =>
      res.end(
        JSON.stringify({
          access_token: "access-token-1",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      )
    const tokenUrl = `${api.origin}/token`
    const { id } = await add(
      pem(rsa.privateKey),
      {
        preset: "custom",
        algorithm: "RS256",
        claims: { scope: "drive.readonly" },
        exchange: { token_url: tokenUrl },
      },
      { keyId: "k1", issuer: "robot@example.com" },
    )

    const answer = await list(id)
    await list(id)

    expect(sent("POST")).toHaveLength(1)
    const form = new URLSearchParams(sent("POST")[0]!.body)
    expect(form.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    )
    expect(
      readJwt(form.get("assertion")!, rsa.publicKey)!.claims,
    ).toMatchObject({
      iss: "robot@example.com",
      aud: tokenUrl,
      scope: "drive.readonly",
    })
    expect(sent("GET").map((call) => call.headers.authorization)).toEqual([
      "Bearer access-token-1",
      "Bearer access-token-1",
    ])
    expect(JSON.stringify(answer)).not.toContain("access-token-1")
  })

  it("signs in as one installation of a GitHub App, at the API's own address", async () => {
    onPost = (_, res) => {
      res.statusCode = 201
      res.end(
        JSON.stringify({
          token: "ghs_installation",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      )
    }
    const { id } = await add(
      pem(rsa.privateKey),
      { preset: "github-installation" },
      { issuer: "Iv23li", installationId: "4711" },
    )
    await list(id)

    expect(sent("POST")[0]!.url).toBe("/app/installations/4711/access_tokens")
    expect(
      readJwt(sent("POST")[0]!.headers.authorization, rsa.publicKey)!.claims
        .iss,
    ).toBe("Iv23li")
    expect(sent("GET")[0]!.headers.authorization).toBe(
      "Bearer ghs_installation",
    )
  })

  it("says what is wrong with a key it cannot sign with, never the key, and sends nothing", async () => {
    const wrong = pem(rsa.privateKey)
    const { id } = await add(
      wrong,
      { preset: "app-store-connect" },
      { keyId: "K" },
    )
    const error = (await list(id).catch((caught: unknown) => caught)) as Error

    expect(error.message).toMatch(/not one for ES256.*private key/)
    expect(error.message).not.toContain(wrong.slice(40, 80))
    expect(api.requests).toHaveLength(0)
    expect((await getServer(ctx, id)).status).toBe("refused")
  })

  const exchanged = () => ({
    preset: "custom",
    algorithm: "RS256",
    exchange: { token_url: `${api.origin}/token` },
  })

  it("passes on how long a token address asks to wait", async () => {
    onPost = (_, res) => {
      res.statusCode = 429
      res.setHeader("retry-after", "30")
      res.end("{}")
    }
    const { id } = await add(pem(rsa.privateKey), exchanged(), {})
    const limited = await list(id).catch((caught: unknown) => caught)

    expect(throttleOf(limited)?.retryAfterMs).toBe(30_000)
  })

  it("holds the token address to the endpoint's address rule, and says so", async () => {
    const { id } = await add(
      pem(rsa.privateKey),
      exchanged(),
      {},
      { baseUrl: "https://api.example.com", publicOnly: true },
    )

    await expect(list(id)).rejects.toThrow(/only reaches public ones/)
    expect(api.requests).toHaveLength(0)
  })

  it("keeps the key id and issuer on the server, and drops them once it no longer signs", async () => {
    const { id, input } = await add(
      pem(apple.privateKey),
      { preset: "app-store-connect" },
      { keyId: "K1", issuer: "I1" },
    )
    const { definitionId } = await getServer(ctx, id)
    const other = await createEndpoint(ctx, {
      ...input,
      name: "Apps 2",
      definitionId,
      signing: undefined,
      jwtValues: { keyId: "K2", issuer: "I2" },
    })
    expect(await storedJwtValues(ctx, id)).toEqual({
      keyId: "K1",
      issuer: "I1",
    })
    expect(await storedJwtValues(ctx, other.id)).toEqual({
      keyId: "K2",
      issuer: "I2",
    })

    await updateEndpoint(ctx, id, {
      ...input,
      specText: null,
      authType: "none",
    })
    expect(await storedJwtValues(ctx, id)).toEqual({})
  })
})

describe("the settings of a JWT", () => {
  const custom = (fields: Record<string, unknown>) => () =>
    checkSigning({
      scheme: "jwt",
      jwt: { preset: "custom", algorithm: "RS256", ...fields },
    })

  it("refuses what would not be what the owner reads", () => {
    expect(custom({ claims: { iss: "someone" } })).toThrow(/iss, sub, aud/)
    expect(custom({ algorithm: "none" })).toThrow(/signing configuration/)
    expect(custom({ lifetime_s: 60, backdate_s: 60 })).toThrow(/further back/)
    for (const token_url of [
      "http://token.example.com",
      "https://me:pw@token.example.com",
      "ftp://token.example.com",
      "nonsense",
    ]) {
      expect(custom({ exchange: { token_url } })).toThrow(/https address/)
    }
  })

  it("takes the values its settings need, and no other", () => {
    expect(() =>
      checkJwtValues({ preset: "app-store-connect" }, { issuer: "I" }),
    ).toThrow(/needs its key id/)
    expect(() =>
      checkJwtValues({ preset: "github-app" }, { issuer: "I", keyId: "K" }),
    ).toThrow(/takes no key id/)
    expect(() =>
      checkJwtValues(
        { preset: "github-installation" },
        { issuer: "I", installationId: "../1" },
      ),
    ).toThrow(/is a number/)
  })
})
