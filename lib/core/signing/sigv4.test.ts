import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { amzDate, canonicalUri, sigV4Headers, signSigV4 } from "./sigv4"

/**
 * AWS's own test suite for Signature Version 4 (aws-sig-v4-test-suite,
 * Apache License 2.0): each case's raw request and the Authorization header
 * AWS says it signs to, read from the copy beside this file.
 */
const suite = JSON.parse(
  readFileSync(
    new URL("./aws-sig-v4-test-suite.json", import.meta.url),
    "utf8",
  ),
) as { cases: Array<{ name: string; request: string; authorization: string }> }

const KEY_ID = "AKIDEXAMPLE"
const SECRET = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"

/** A raw request of the suite: its request line, headers and body. */
function parseRequest(raw: string) {
  const [head, ...rest] = raw.split("\n\n")
  const lines = head!.split("\n")
  const [method, target] = lines[0]!.split(" ")
  const headers: Array<[string, string]> = []

  for (const line of lines.slice(1)) {
    if (/^\s/.test(line) && headers.length > 0) {
      const last = headers[headers.length - 1]!
      last[1] = `${last[1]},${line.trim()}`
      continue
    }

    const at = line.indexOf(":")
    headers.push([line.slice(0, at), line.slice(at + 1)])
  }

  // The request target: the path, then its query (the last " HTTP/1.1" off).
  const requestTarget = lines[0]!
    .slice(method!.length + 1)
    .replace(/ HTTP\/1\.1$/, "")
  const at = requestTarget.indexOf("?")

  return {
    method: method!,
    path: at === -1 ? requestTarget : requestTarget.slice(0, at),
    query: at === -1 ? "" : requestTarget.slice(at + 1),
    headers,
    body: Buffer.from(rest.join("\n\n"), "utf8"),
    target,
  }
}

describe("AWS Signature Version 4", () => {
  it("has the suite's cases", () => {
    expect(suite.cases.length).toBeGreaterThanOrEqual(25)
  })

  for (const test of suite.cases) {
    it(`signs ${test.name} as AWS does`, () => {
      const request = parseRequest(test.request)
      const date = request.headers.find(
        ([name]) => name.toLowerCase() === "x-amz-date",
      )![1]

      expect(
        signSigV4({
          ...request,
          accessKeyId: KEY_ID,
          secretAccessKey: SECRET,
          region: "us-east-1",
          service: "service",
          amzDate: date,
        }).authorization,
      ).toBe(test.authorization)
    })
  }

  it("signs S3's path once, unnormalized, and others twice", () => {
    expect(canonicalUri("/a%20b/../c", "s3")).toBe("/a%20b/../c")
    expect(canonicalUri("/a%20b/../c", "execute-api")).toBe("/c")
    expect(canonicalUri("/a%20b/c", "execute-api")).toBe("/a%2520b/c")
  })

  it("adds the date, the payload hash for S3 and the session token, and signs them", () => {
    const now = Date.UTC(2015, 7, 30, 12, 36, 0)
    expect(amzDate(now)).toBe("20150830T123600Z")

    const headers = sigV4Headers(
      {
        method: "GET",
        url: "https://bucket.s3.eu-central-1.amazonaws.com/key.txt",
        headers: { accept: "*/*" },
        body: Buffer.alloc(0),
      },
      { accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "tok" },
      { region: "eu-central-1", service: "s3" },
      now,
    )

    expect(headers["x-amz-date"]).toBe("20150830T123600Z")
    expect(headers["x-amz-content-sha256"]).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    )
    expect(headers["x-amz-security-token"]).toBe("tok")
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/eu-central-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    )
    expect(JSON.stringify(headers)).not.toContain(SECRET)
  })

  it("signs every x-amz-* header the request carries, PCP's own over one of the same name", () => {
    const sign = (headers: Record<string, string>) =>
      sigV4Headers(
        {
          method: "GET",
          url: "https://bucket.s3.eu-central-1.amazonaws.com/key.txt",
          headers,
          body: Buffer.alloc(0),
        },
        { accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "" },
        { region: "eu-central-1", service: "s3" },
        Date.UTC(2015, 7, 30, 12, 36, 0),
      ).authorization!
    const signed = sign({
      accept: "*/*",
      "x-amz-acl": "private",
      "X-Amz-Meta-Note": "a  b",
    })

    expect(signed).toContain(
      "SignedHeaders=host;x-amz-acl;x-amz-content-sha256;x-amz-date;x-amz-meta-note,",
    )
    expect(
      sign({ "x-amz-acl": "public-read", "x-amz-meta-note": "a b" }),
    ).not.toBe(signed)
    expect(sign({ "x-amz-date": "19700101T000000Z" })).toBe(sign({}))
  })
})
