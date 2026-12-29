import { afterEach, describe, expect, it } from "vitest"

import type { CallOutcome } from "../openapi/call"
import type { BuiltRequest } from "../openapi/request"
import { checkSigning } from "./config"
import { HYXI_SIGNING } from "./examples"
import { createFakeSignedApi } from "./fake-signed-api"
import { answerCode, makeSigner, TokenRefused } from "./signer"
import { forgetAllTokens } from "./token"

const config = checkSigning(HYXI_SIGNING)
const ORIGIN = "https://hyxi.example"

/** Sends a request to the fake as executeCall would hand it back. */
function sender(fake: ReturnType<typeof createFakeSignedApi>) {
  return async (request: BuiltRequest): Promise<CallOutcome> => {
    const answer = fake.handle({
      method: request.method,
      url: request.url.replace(ORIGIN, ""),
      headers: request.headers,
      body: typeof request.body === "string" ? request.body : "",
    })!
    const json = JSON.parse(answer.body) as Record<string, unknown>

    return {
      status: answer.status,
      result: {
        content: [{ type: "text", text: answer.body }],
        structuredContent: json,
      },
    }
  }
}

function request(path: string, method: "GET" | "POST" = "GET"): BuiltRequest {
  return {
    url: `${ORIGIN}/signed${path}`,
    method,
    headers: { accept: "application/json" },
    ...(method === "POST" ? { body: '{"pageSize":10}' } : {}),
  }
}

function signerFor(
  fake: ReturnType<typeof createFakeSignedApi>,
  now: () => number = Date.now,
) {
  return makeSigner(
    config,
    {
      keyId: fake.keys.accessKey,
      secret: fake.keys.secretKey,
      token: "",
      tokenSecret: "",
    },
    {
      id: "server-1",
      name: "HYXi",
      url: `${ORIGIN}/signed`,
      publicOnly: false,
    },
    { now },
  )
}

async function sendSigned(
  fake: ReturnType<typeof createFakeSignedApi>,
  signer: ReturnType<typeof signerFor>,
  built: BuiltRequest,
) {
  const send = sender(fake)
  const headers = await signer.sign(built, send)
  return send({ ...built, headers: { ...built.headers, ...lower(headers) } })
}

function lower(headers: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  )
}

afterEach(() => forgetAllTokens())

describe("a recipe's token step", () => {
  it("gets a token once, signs with it and keeps it in memory for the next call", async () => {
    const fake = createFakeSignedApi()
    const signer = signerFor(fake)

    const first = await sendSigned(
      fake,
      signer,
      request("/api/plant/v1/page", "POST"),
    )
    const second = await sendSigned(
      fake,
      signerFor(fake),
      request("/api/device/v2/queryDeviceData?deviceSn=S1"),
    )

    expect(first.status).toBe(200)
    expect(second.result.structuredContent).toMatchObject({
      data: { deviceSn: "S1" },
    })
    expect(fake.tokens).toHaveLength(1)
    expect(fake.seen.map((s) => s.outcome)).toEqual(["token", "ok", "ok"])
  })

  it("keeps every key and token in what it scrubs", async () => {
    const fake = createFakeSignedApi()
    const signer = signerFor(fake)
    await sendSigned(fake, signer, request("/api/plant/v1/page", "POST"))

    expect(signer.redact()).toEqual(
      expect.arrayContaining([
        fake.keys.accessKey,
        fake.keys.secretKey,
        `Bearer ${fake.tokens[0]}`,
        fake.tokens[0],
      ]),
    )
  })

  it("asks for a new token when the API says the old one is no good", async () => {
    const fake = createFakeSignedApi()
    const signer = signerFor(fake)
    await sendSigned(fake, signer, request("/api/plant/v1/page", "POST"))
    fake.revokeTokens()

    const refused = await sendSigned(
      fake,
      signer,
      request("/api/plant/v1/page", "POST"),
    )
    expect(signer.judge(refused)).toEqual({
      renew: true,
      clock: false,
      code: "A000002",
    })

    signer.forget()
    const again = await sendSigned(
      fake,
      signer,
      request("/api/plant/v1/page", "POST"),
    )

    expect(again.result.structuredContent).toMatchObject({ code: "0" })
    expect(fake.tokens).toHaveLength(2)
  })

  it("refreshes a token ahead of its end, and not before", async () => {
    const fake = createFakeSignedApi()
    let now = Date.now()
    const clock = () => now
    await sendSigned(
      fake,
      signerFor(fake, clock),
      request("/api/plant/v1/page", "POST"),
    )

    // 7200 s, refreshed 300 s early.
    now += (7200 - 301) * 1000
    fake.skew.ms = (7200 - 301) * 1000
    await sendSigned(
      fake,
      signerFor(fake, clock),
      request("/api/plant/v1/page", "POST"),
    )
    expect(fake.tokens).toHaveLength(1)

    now += 2000
    fake.skew.ms += 2000
    await sendSigned(
      fake,
      signerFor(fake, clock),
      request("/api/plant/v1/page", "POST"),
    )
    expect(fake.tokens).toHaveLength(2)
  })

  it("says the clock is off when the API refuses the request's time", async () => {
    const fake = createFakeSignedApi()
    fake.skew.ms = 10 * 60 * 1000

    const error = await sendSigned(
      fake,
      signerFor(fake),
      request("/api/plant/v1/page", "POST"),
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(TokenRefused)
    expect((error as Error).message).toMatch(
      /HYXi refused the request's time \(A000006\).*clock/,
    )
  })

  it("reads a data call's clock code as the clock, not as a token to renew", async () => {
    const fake = createFakeSignedApi()
    const signer = signerFor(fake)
    await sendSigned(fake, signer, request("/api/plant/v1/page", "POST"))
    fake.skew.ms = 10 * 60 * 1000

    const refused = await sendSigned(
      fake,
      signer,
      request("/api/plant/v1/page", "POST"),
    )

    expect(signer.judge(refused)).toEqual({
      renew: false,
      clock: true,
      code: "A000006",
    })
    expect(answerCode(config, refused.result)).toBe("A000006")
  })

  it("refuses the token request with a key pair the API does not know, without the secret", async () => {
    const fake = createFakeSignedApi()
    const signer = makeSigner(
      config,
      {
        keyId: fake.keys.accessKey,
        secret: "wrong-secret-value",
        token: "",
        tokenSecret: "",
      },
      {
        id: "server-2",
        name: "HYXi",
        url: `${ORIGIN}/signed`,
        publicOnly: false,
      },
    )

    const error = await sendSigned(
      fake,
      signer,
      request("/api/plant/v1/page", "POST"),
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(TokenRefused)
    expect((error as TokenRefused).refused).toBe(true)
    expect((error as Error).message).toMatch(
      /refused PCP's token request \(HTTP 200, code A000005\)/,
    )
    expect((error as Error).message).not.toContain("wrong-secret-value")
  })
})

describe("the built-in schemes' signers", () => {
  it("signs with AWS Signature V4 and OAuth 1.0a, needing no token step", async () => {
    const keys = { keyId: "AKID", secret: "SECRET", token: "", tokenSecret: "" }
    const endpoint = {
      id: "s",
      name: "API",
      url: "https://api.example",
      publicOnly: false,
    }
    const built: BuiltRequest = {
      url: "https://api.example/v1/x?a=1",
      method: "GET",
      headers: {},
    }
    const noSend = async () => {
      throw new Error("no token call")
    }

    const aws = await makeSigner(
      checkSigning({
        scheme: "aws-sigv4",
        region: "eu-west-1",
        service: "execute-api",
      }),
      keys,
      endpoint,
    ).sign(built, noSend)
    const oauth = await makeSigner(
      checkSigning({ scheme: "oauth1-hmac-sha1" }),
      keys,
      endpoint,
      { nonce: () => "abc" },
    ).sign(built, noSend)

    expect(aws.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-west-1\/execute-api\/aws4_request, /,
    )
    expect(oauth.authorization).toMatch(
      /^OAuth oauth_consumer_key="AKID", oauth_signature_method="HMAC-SHA1", oauth_timestamp="\d+", oauth_nonce="abc", oauth_version="1.0", oauth_signature="/,
    )
  })
})
