import { createHash, createHmac, timingSafeEqual } from "node:crypto"

/**
 * An API that wants HYXi's signed requests (#228), for tests: the unit
 * tests mount it on startTestApi, the e2e suite on its fake upstream. It
 * checks each request's signature its own way, written from HYXi's scheme
 * and not through PCP's recipe code, hands out tokens from its token call,
 * and answers HYXi's codes: A000002 for a token it does not know (expired
 * or revoked), A000005 for a bad signature, A000006 for a time too far
 * from its own clock. Everything is in memory.
 */

export type FakeSignedRequest = {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

export type FakeSignedAnswer = { status: number; type: string; body: string }

export type FakeSignedApi = {
  /** The answer to a request under `base`, or null for one elsewhere. */
  handle(request: FakeSignedRequest): FakeSignedAnswer | null
  /** The OpenAPI document, its server at `<origin><base>`. */
  spec(origin: string): unknown
  readonly keys: { accessKey: string; secretKey: string }
  /** Every token it handed out, in order. */
  readonly tokens: string[]
  /** What it made of each request: "token", "ok" or the code it refused. */
  readonly seen: Array<{ path: string; outcome: string }>
  /** Forgets every token, as a token that expired early. */
  revokeTokens(): void
  /** How far the API's clock is from the machine's, in ms. */
  skew: { ms: number }
}

const TOKEN_PATH = "/api/authorization/v1/token"
const MAX_SKEW_MS = 5 * 60 * 1000

function header(request: FakeSignedRequest, name: string): string {
  const value = request.headers[name.toLowerCase()]
  return typeof value === "string" ? value : ""
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createFakeSignedApi({
  base = "/signed",
  accessKey = "AK_fake_0123456789",
  secretKey = "SK_fake_secret_abcdef0123456789",
}: {
  base?: string
  accessKey?: string
  secretKey?: string
} = {}): FakeSignedApi {
  const tokens: string[] = []
  const live = new Set<string>()
  const seen: FakeSignedApi["seen"] = []
  const skew = { ms: 0 }

  const answer = (status: number, body: unknown): FakeSignedAnswer => ({
    status,
    type: "application/json",
    body: JSON.stringify(body),
  })
  const refuse = (path: string, code: string, msg: string) => {
    seen.push({ path, outcome: code })
    return answer(200, { code, success: false, msg })
  }

  /** HYXi's signature, worked out here from its description. */
  function expected(
    request: FakeSignedRequest,
    path: string,
    token: string,
    hashed: string,
  ): string {
    const stringToSign = `${path}\n${request.method.toUpperCase()}\n${createHash("sha512").update(hashed).digest("hex")}\n`
    const signed = `${accessKey}${token}${header(request, "timestamp")}${header(request, "nonce")}${stringToSign}`
    return createHmac("sha512", secretKey).update(signed).digest("base64")
  }

  function handle(request: FakeSignedRequest): FakeSignedAnswer | null {
    const url = new URL(request.url, "http://fake.invalid")

    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      return null
    }

    const path = url.pathname
    const inner = path.slice(base.length)

    if (inner === "/openapi.json") {
      return null
    }

    if (header(request, "accesskey") !== accessKey) {
      return refuse(path, "A000001", "Unknown accessKey.")
    }

    if (!/^[0-9a-f]{8}$/.test(header(request, "nonce"))) {
      return refuse(path, "A000005", "Bad nonce.")
    }

    const timestamp = Number(header(request, "timestamp"))

    if (
      !Number.isSafeInteger(timestamp) ||
      Math.abs(Date.now() + skew.ms - timestamp) > MAX_SKEW_MS
    ) {
      return refuse(path, "A000006", "Request time is invalid.")
    }

    if (inner === TOKEN_PATH) {
      if (
        request.method !== "POST" ||
        header(request, "sign-headers") !== "grantType" ||
        header(request, "authorization") !== "" ||
        request.body !== '{"grantType":1}' ||
        !same(
          header(request, "sign"),
          expected(request, path, "", "grantType:1"),
        )
      ) {
        return refuse(path, "A000005", "Signature check failed.")
      }

      const token = `eyJfake.${tokens.length + 1}.sig`
      tokens.push(token)
      live.add(token)
      seen.push({ path, outcome: "token" })
      return answer(200, {
        code: "0",
        success: true,
        data: { access_token: token, expires_in: 7200 },
      })
    }

    const authorization = header(request, "authorization")

    if (
      !same(header(request, "sign"), expected(request, path, authorization, ""))
    ) {
      return refuse(path, "A000005", "Signature check failed.")
    }

    if (!live.has(authorization.replace(/^Bearer /, ""))) {
      return refuse(path, "A000002", "Token expired.")
    }

    seen.push({ path, outcome: "ok" })

    if (inner === "/api/plant/v1/page" && request.method === "POST") {
      return answer(200, {
        code: "0",
        success: true,
        data: {
          list: [{ plantId: "P1", plantName: "Home" }],
          // An API that repeats what it was sent: the scrub test.
          echo: { authorization, accessKey },
        },
      })
    }

    if (
      inner === "/api/device/v2/queryDeviceData" &&
      request.method === "GET"
    ) {
      return answer(200, {
        code: "0",
        success: true,
        data: { deviceSn: url.searchParams.get("deviceSn"), power_w: 1234 },
      })
    }

    return answer(404, { code: "404", success: false, msg: "Not found." })
  }

  return {
    handle,
    keys: { accessKey, secretKey },
    tokens,
    seen,
    skew,
    revokeTokens: () => live.clear(),
    spec: (origin: string) => ({
      openapi: "3.0.3",
      info: { title: "Signed API", version: "1.0.0" },
      servers: [{ url: `${origin}${base}` }],
      paths: {
        "/api/plant/v1/page": {
          post: {
            operationId: "listPlants",
            summary: "List plants",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      pageSize: { type: "integer" },
                      currentPage: { type: "integer" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "Plants" } },
          },
        },
        "/api/device/v2/queryDeviceData": {
          get: {
            operationId: "queryDeviceData",
            summary: "Read a device's data",
            parameters: [
              {
                name: "deviceSn",
                in: "query",
                required: true,
                schema: { type: "string" },
              },
            ],
            responses: { "200": { description: "Data" } },
          },
        },
      },
    }),
  }
}
