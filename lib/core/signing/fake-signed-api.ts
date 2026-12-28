import {
  createHash,
  createHmac,
  type KeyObject,
  timingSafeEqual,
  verify,
} from "node:crypto"

/**
 * An API that wants HYXi's signed requests (#228), for tests: the unit
 * tests mount it on startTestApi, the e2e suite on its fake upstream. It
 * checks each request's signature its own way, written from HYXi's scheme
 * and not through PCP's recipe code, hands out tokens from its token call,
 * and answers HYXi's codes: A000002 for a token it does not know (expired
 * or revoked), A000005 for a bad signature, A000006 for a time too far
 * from its own clock. Everything is in memory.
 *
 * checkSigV4 and checkOAuth1, at the end, check the built-in schemes'
 * requests the same way: from what arrived, not through PCP's signers.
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

/** RFC 3986 percent-encoding, written apart from the signers' own. */
function rfc3986(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** The query of a request target as raw name and value pairs. */
function rawPairs(target: string): Array<[string, string]> {
  const at = target.indexOf("?")

  return (at === -1 ? "" : target.slice(at + 1))
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const [name, ...value] = pair.split("=")
      return [name!, value.join("=")]
    })
}

function sortedPairs(pairs: Array<[string, string]>): string {
  return pairs
    .map(([name, value]) => [rfc3986(name), rfc3986(value)] as const)
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map((pair) => pair.join("="))
    .join("&")
}

/**
 * AWS's check of a Signature V4 request, from the request as it arrived and
 * not through sigv4.ts: "ok", or why it is refused. A "+" in the query is a
 * plus (only percent-escapes are decoded), and an x-amz-* header that is not
 * signed is refused, as S3 does. Paths are taken as already normalized.
 */
export function checkSigV4(
  request: FakeSignedRequest,
  keys: { accessKeyId: string; secretAccessKey: string },
): string {
  const parsed =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      header(request, "authorization"),
    )

  if (!parsed) return "MissingAuthenticationToken"

  const [, keyId, day, region, service, names, signature] = parsed
  const signed = names!.split(";")
  const date = header(request, "x-amz-date")
  const sha256 = (text: string) =>
    createHash("sha256").update(text).digest("hex")
  const bodyHash = sha256(request.body)

  if (keyId !== keys.accessKeyId) return "InvalidAccessKeyId"
  if (!date.startsWith(day!)) return "SignatureDoesNotMatch"
  if (!signed.includes("host")) return "AccessDenied: host is not signed"

  for (const name of Object.keys(request.headers)) {
    if (name.startsWith("x-amz-") && !signed.includes(name)) {
      return `AccessDenied: ${name} is not signed`
    }
  }

  if (
    service === "s3" &&
    header(request, "x-amz-content-sha256") !== bodyHash
  ) {
    return "XAmzContentSHA256Mismatch"
  }

  const path = request.url.split("?", 1)[0]!
  const canonical = [
    request.method,
    path
      .split("/")
      .map((part) =>
        rfc3986(service === "s3" ? decodeURIComponent(part) : part),
      )
      .join("/"),
    sortedPairs(
      rawPairs(request.url).map(([name, value]) => [
        decodeURIComponent(name),
        decodeURIComponent(value),
      ]),
    ),
    ...signed.map(
      (name) => `${name}:${header(request, name).trim().replace(/ +/g, " ")}`,
    ),
    "",
    names,
    bodyHash,
  ].join("\n")
  const scope = [day, region, service, "aws4_request"]
  const key = scope.reduce<string | Buffer>(
    (previous, part) => createHmac("sha256", previous).update(part!).digest(),
    `AWS4${keys.secretAccessKey}`,
  )
  const expected = createHmac("sha256", key)
    .update(
      ["AWS4-HMAC-SHA256", date, scope.join("/"), sha256(canonical)].join("\n"),
    )
    .digest("hex")

  return same(signature!, expected) ? "ok" : "SignatureDoesNotMatch"
}

/**
 * RFC 5849's check of an OAuth 1.0a HMAC-SHA1 request without a form body,
 * from the request as it arrived at `origin`: "ok", or why it is refused.
 */
export function checkOAuth1(
  request: FakeSignedRequest,
  origin: string,
  keys: { consumerKey: string; consumerSecret: string },
): string {
  const fields = [
    ...header(request, "authorization").matchAll(/(oauth_\w+)="([^"]*)"/g),
  ].map((match): [string, string] => [match[1]!, decodeURIComponent(match[2]!)])
  const field = (name: string) => fields.find(([key]) => key === name)?.[1]

  if (field("oauth_consumer_key") !== keys.consumerKey) {
    return "consumer_key_unknown"
  }

  const form = (text: string) => decodeURIComponent(text.replace(/\+/g, " "))
  const base = [
    request.method,
    `${origin}${request.url.split("?", 1)[0]}`,
    sortedPairs([
      ...rawPairs(request.url).map(([name, value]): [string, string] => [
        form(name),
        form(value),
      ]),
      ...fields.filter(([name]) => name !== "oauth_signature"),
    ]),
  ]
    .map(rfc3986)
    .join("&")
  const expected = createHmac("sha1", `${rfc3986(keys.consumerSecret)}&`)
    .update(base)
    .digest("base64")

  return same(field("oauth_signature") ?? "", expected)
    ? "ok"
    : "signature_invalid"
}

/**
 * The header and claims of the JWT in a request's Authorization header, or
 * of `token`, when `publicKey` signed it and it has not run out; else null.
 */
export function readJwt(
  token: string | undefined,
  publicKey: KeyObject,
): { header: Record<string, unknown>; claims: Record<string, unknown> } | null {
  const [header, claims, signature] = (token ?? "")
    .replace(/^Bearer /, "")
    .split(".")

  if (
    !header ||
    !claims ||
    !signature ||
    !verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    )
  ) {
    return null
  }

  const read = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >
  const said = read(claims)

  return Number(said.exp) * 1000 > Date.now()
    ? { header: read(header), claims: said }
    : null
}
