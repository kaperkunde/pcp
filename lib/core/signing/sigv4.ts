import { createHash, createHmac } from "node:crypto"

/**
 * AWS Signature Version 4 (AWS's "Create a signed AWS API request"), as
 * its published test suite (aws-sig-v4-test-suite) checks it: the
 * canonical request, the string to sign, the signing key derived from the
 * secret access key, the date, the region and the service, and the
 * Authorization header. S3 and what speaks its API (Cloudflare R2,
 * Backblaze B2, MinIO, Hetzner) sign the path as it is sent and the
 * payload's hash in x-amz-content-sha256; every other service normalizes
 * the path and encodes it once more.
 *
 * Pure: the keys come in as arguments from upstream.ts, which decrypted
 * them, and nothing here keeps them.
 */

const ALGORITHM = "AWS4-HMAC-SHA256"

/** RFC 3986 percent-encoding, as SigV4's UriEncode: only A-Z a-z 0-9 - . _ ~ stay. */
export function uriEncode(text: string): string {
  return Array.from(Buffer.from(text, "utf8"))
    .map((byte) => {
      const char = String.fromCharCode(byte)
      return /[A-Za-z0-9\-._~]/.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
    })
    .join("")
}

function decodePercent(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** RFC 3986 5.2.4, with empty segments ("//") collapsed as SigV4 does. */
function normalizePath(path: string): string {
  const trailing = path.length > 1 && /\/\.{0,2}$/.test(path)
  const out: string[] = []

  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue
    }

    if (segment === "..") {
      out.pop()
      continue
    }

    out.push(segment)
  }

  const joined = `/${out.join("/")}`
  return trailing && joined !== "/" ? `${joined}/` : joined
}

/**
 * The canonical URI of a path as it goes on the wire. S3: each segment
 * decoded and encoded once, never normalized. Others: normalized, then each
 * segment of what is sent encoded again.
 */
export function canonicalUri(path: string, service: string): string {
  const wire = path === "" ? "/" : path

  if (service === "s3") {
    return wire
      .split("/")
      .map((segment) => uriEncode(decodePercent(segment)))
      .join("/")
  }

  return normalizePath(wire)
    .split("/")
    .map((segment) => uriEncode(segment))
    .join("/")
}

/** The canonical query: every pair decoded, encoded, sorted by name then value. */
export function canonicalQuery(query: string): string {
  return query
    .replace(/^\?/, "")
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const at = pair.indexOf("=")
      const name = at === -1 ? pair : pair.slice(0, at)
      const value = at === -1 ? "" : pair.slice(at + 1)
      return [uriEncode(decodePercent(name)), uriEncode(decodePercent(value))]
    })
    .sort(([a, x], [b, y]) =>
      a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : x! > y! ? 1 : 0,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join("&")
}

export type SigV4Input = {
  method: string
  /** The path as it goes on the wire. */
  path: string
  /** The query as it goes on the wire, without its "?". */
  query: string
  /** Every header to sign, as sent (a name may repeat). */
  headers: Array<[string, string]>
  body: Buffer
  accessKeyId: string
  secretAccessKey: string
  region: string
  service: string
  /** YYYYMMDD'T'HHMMSS'Z', as in x-amz-date. */
  amzDate: string
}

export type SigV4Result = {
  canonicalRequest: string
  stringToSign: string
  signedHeaders: string
  signature: string
  authorization: string
}

function hmac(key: Buffer | string, text: string): Buffer {
  return createHmac("sha256", key).update(text, "utf8").digest()
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

/** The signature and Authorization header for one request. */
export function signSigV4(input: SigV4Input): SigV4Result {
  const grouped = new Map<string, string[]>()

  for (const [name, value] of input.headers) {
    const key = name.toLowerCase().trim()
    const clean = value.trim().replace(/\s+/g, " ")
    grouped.set(key, [...(grouped.get(key) ?? []), clean])
  }

  const names = [...grouped.keys()].sort()
  const canonicalHeaders = names
    .map((name) => `${name}:${grouped.get(name)!.join(",")}\n`)
    .join("")
  const signedHeaders = names.join(";")
  const payloadHash =
    grouped.get("x-amz-content-sha256")?.[0] ?? sha256Hex(input.body)
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(input.path, input.service),
    canonicalQuery(input.query),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n")
  const date = input.amzDate.slice(0, 8)
  const scope = `${date}/${input.region}/${input.service}/aws4_request`
  const stringToSign = [
    ALGORITHM,
    input.amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n")
  const key = hmac(
    hmac(
      hmac(hmac(`AWS4${input.secretAccessKey}`, date), input.region),
      input.service,
    ),
    "aws4_request",
  )
  const signature = hmac(key, stringToSign).toString("hex")

  return {
    canonicalRequest,
    stringToSign,
    signedHeaders,
    signature,
    authorization: `${ALGORITHM} Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

/** x-amz-date's form of a moment. */
export function amzDate(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")
}

/**
 * The headers PCP adds to a request it sends to an AWS-style API: the
 * date, the payload's hash (S3), the session token when there is one, and
 * the Authorization header over the host, the content type, those and every
 * other x-amz-* header the request carries (an operation's own arguments,
 * such as x-amz-acl), which S3 refuses when it is not signed.
 */
export function sigV4Headers(
  request: {
    method: string
    url: string
    headers: Record<string, string>
    body: Buffer
  },
  keys: { accessKeyId: string; secretAccessKey: string; sessionToken: string },
  scope: { region: string; service: string },
  now: number,
): Record<string, string> {
  const url = new URL(request.url)
  const added: Record<string, string> = { "x-amz-date": amzDate(now) }

  if (scope.service === "s3") {
    added["x-amz-content-sha256"] = sha256Hex(request.body)
  }

  if (keys.sessionToken) {
    added["x-amz-security-token"] = keys.sessionToken
  }

  const carried = Object.fromEntries(
    Object.entries(request.headers)
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => name.startsWith("x-amz-")),
  )
  const signed: Array<[string, string]> = [
    ["host", url.host],
    // PCP's own last: they replace one of the same name, as when it is sent.
    ...Object.entries({ ...carried, ...added }),
    ...(request.headers["content-type"]
      ? [["content-type", request.headers["content-type"]] as [string, string]]
      : []),
  ]
  const { authorization } = signSigV4({
    method: request.method,
    path: url.pathname,
    query: url.search,
    headers: signed,
    body: request.body,
    accessKeyId: keys.accessKeyId,
    secretAccessKey: keys.secretAccessKey,
    region: scope.region,
    service: scope.service,
    amzDate: added["x-amz-date"]!,
  })

  return { ...added, authorization }
}
