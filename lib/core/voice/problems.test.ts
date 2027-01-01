import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { createSecret } from "../secrets"
import { saveSupportConfig } from "../support/config"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { FAKE_PUBLIC_URL, type FakePhone, signInPhone } from "./fake-phone"
import {
  MAX_PROBLEM_BODY_BYTES,
  MAX_PROBLEM_LOG_BYTES,
  PROBLEM_RATE,
} from "./limits"

// A problem reported in the voice app, against a fake of the support intake.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))
vi.mock("./limits", async (original) => ({
  ...(await original<typeof import("./limits")>()),
  PROBLEM_SEND_TIMEOUT_MS: 1_000,
}))

const { POST } = await import("@/app/api/voice/v1/problems/route")

const KEY = "support-test-key-0123456789"
const SEND_KEY = "5f0c2c1e-3a53-4b0e-9d0f-0b6f5f1f7a11"
const TEXT =
  "The call ends by itself.\n\nPCP Voice 1.2.3 (45), iPhone 17 Pro, iOS 26.4.1"
const LOGS = [
  { name: "app.log", text: '10:02 "start" nas.example.net\n10:03 ünd\n' },
  { name: "call.log", text: "one\r\ntwo" },
]

type Body = Record<string, unknown>

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let intake: Server
let url: string
let got: Array<{ path?: string; auth?: string; sendKey: unknown; body: Body }>
/** What the intake answers; null never answers. */
let answer: (body: Body) => [status: number, said: unknown] | null

beforeEach(async () => {
  resetRateLimits()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx)
  got = []
  answer = () => [201, { outcome: "received", issue: 4 }]
  intake = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      got.push({
        path: req.url,
        auth: req.headers.authorization,
        sendKey: req.headers["idempotency-key"],
        body,
      })
      const said = answer(body)
      if (!said) return
      res
        .writeHead(said[0], { "Content-Type": "application/json" })
        .end(JSON.stringify(said[1]))
    })
  })
  await new Promise<void>((done) => intake.listen(0, "127.0.0.1", done))
  url = `http://127.0.0.1:${(intake.address() as AddressInfo).port}`
})

afterEach(async () => {
  resetRateLimits()
  intake.closeAllConnections()
  await new Promise((done) => intake.close(done))
  await cleanup()
})

const settings = (over: object = {}) =>
  saveSupportConfig(ctx, {
    on: true,
    page: `${url}/team/pcp`,
    directUrl: "",
    secretId: null,
    agent: "ask",
    ...over,
  })

async function withKey() {
  const { id } = await createSecret(ctx, { name: "support", value: KEY })
  await settings({ directUrl: url, secretId: id, email: "ada@example.org" })
}

async function report(
  body: unknown = { text: TEXT, logs: LOGS },
  headers: Record<string, string> = {},
) {
  const response = await POST(
    new Request(`${FAKE_PUBLIC_URL}/api/voice/v1/problems`, {
      method: "POST",
      headers: { ...phone.headers, "idempotency-key": SEND_KEY, ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  )
  return { status: response.status, said: await response.json() }
}

const supportPage = {
  status: 403,
  said: {
    error: {
      code: "needs_owner",
      kind: "setup",
      url: expect.stringMatching(/^https?:\/\/[^/]+\/support$/),
    },
  },
}

describe("a problem reported in the app", () => {
  it("goes to the support page's app with its files as they are, and is not kept", async () => {
    await settings({ email: "ada@example.org" })

    expect(await report()).toEqual({
      status: 201,
      said: { outcome: "received" },
    })
    expect(got).toEqual([
      {
        path: "/api/v1/apps/team/pcp/reports",
        auth: undefined,
        sendKey: SEND_KEY,
        body: { text: TEXT, logs: LOGS, email: "ada@example.org" },
      },
    ])
    expect(await db().supportReport.count()).toBe(0)
  })

  it("goes with the owner's key as vouched for, without their address", async () => {
    await withKey()
    answer = () => [201, { id: "r", issue: 9, outcome: "new" }]

    expect(await report()).toMatchObject({
      status: 201,
      said: { outcome: "received" },
    })
    expect(got).toEqual([
      {
        path: "/api/v1/reports",
        auth: `Bearer ${KEY}`,
        sendKey: SEND_KEY,
        body: {
          reporter: expect.stringMatching(/^pcp-/),
          reporterTrusted: true,
          text: TEXT,
          logs: LOGS,
        },
      },
    ])
  })

  it("has addresses taken out of its text", async () => {
    await settings()
    await report({ text: "It fails at https://nas.example.net for me." })

    expect(got[0]!.body).toEqual({ text: "It fails at [address] for me." })
  })

  it("says when it arrives only with the mailed link", async () => {
    await settings({ email: "ada@example.org" })
    answer = () => [
      201,
      { outcome: "confirm_email", issue: null, mailed: true },
    ]

    expect(await report()).toEqual({
      status: 201,
      said: { outcome: "confirm_email" },
    })
  })

  it("goes without what an older support system does not know", async () => {
    await settings()
    answer = (body) =>
      "logs" in body
        ? [400, { field: undefined }]
        : [201, { outcome: "received", issue: 4 }]
    expect((await report()).status).toBe(201)
    expect(got.map(({ body }) => Object.keys(body))).toEqual([
      ["text", "logs"],
      ["text"],
    ])

    got = []
    await withKey()
    answer = (body) =>
      "logs" in body || "reporterTrusted" in body
        ? [400, {}]
        : [201, { issue: 4, outcome: "new" }]
    expect((await report()).status).toBe(201)
    expect(
      got.map(({ body }) => ["logs" in body, "reporterTrusted" in body]),
    ).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ])
    expect(new Set(got.map(({ sendKey }) => sendKey))).toEqual(
      new Set([SEND_KEY]),
    )
  })
})

describe("what the owner has to set up first", () => {
  it("leads to the Support page while reports are off or cannot be sent", async () => {
    await settings({ on: false })
    expect(await report()).toMatchObject(supportPage)
    await settings({ page: url })
    expect(await report()).toMatchObject(supportPage)
    expect(got).toEqual([])
  })

  it("leads there for a missing address, asked once, and for a refused key", async () => {
    await settings()
    answer = () => [400, { field: "email" }]
    expect(await report()).toMatchObject(supportPage)
    expect(got).toHaveLength(1)

    await withKey()
    answer = () => [401, {}]
    expect(await report()).toMatchObject(supportPage)
  })
})

describe("a report that did not arrive", () => {
  it("is upstream or timeout", async () => {
    await settings()
    answer = () => [500, {}]
    expect(await report()).toMatchObject({
      status: 502,
      said: { error: { code: "upstream" } },
    })
    answer = () => null
    expect(await report()).toMatchObject({
      status: 504,
      said: { error: { code: "timeout" } },
    })
  })
})

describe("what is refused unsent", () => {
  it("is anything outside its bounds", async () => {
    await settings()
    const half = "é".repeat(MAX_PROBLEM_LOG_BYTES / 4)
    const file = (text: string) => ({ name: "a.log", text })

    for (const body of [
      { text: "Too short" },
      { text: "x".repeat(10_001) },
      { text: TEXT, logs: Array.from({ length: 6 }, () => file("x")) },
      { text: TEXT, logs: [file(half), file(half), file("x")] },
      { text: TEXT, logs: [{ name: "", text: "x" }] },
    ]) {
      expect(await report(body)).toMatchObject({
        status: 400,
        said: { error: { code: "validation" } },
      })
    }
    expect(got).toEqual([])
    resetRateLimits()

    expect(
      await report({ text: TEXT, logs: [file(half), file(half)] }),
    ).toMatchObject({ status: 201 })
    expect(
      await report({ text: TEXT, more: "x".repeat(MAX_PROBLEM_BODY_BYTES) }),
    ).toMatchObject({ status: 413 })
    expect(
      await report(undefined, { "idempotency-key": "again" }),
    ).toMatchObject({
      status: 400,
      said: { error: { field: "Idempotency-Key" } },
    })
    expect(got).toHaveLength(1)
  })

  it("is an assistant's token, and more than a phone may send", async () => {
    await settings()
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    expect(
      await report(undefined, { authorization: `Bearer ${token}` }),
    ).toMatchObject({ said: { error: { code: "not_voice_device" } } })

    for (let i = 0; i < PROBLEM_RATE.max; i++) {
      expect((await report()).status).toBe(201)
    }
    expect(await report()).toMatchObject({
      status: 429,
      said: { error: { code: "paced" } },
    })
    expect(got).toHaveLength(PROBLEM_RATE.max)
  })
})
