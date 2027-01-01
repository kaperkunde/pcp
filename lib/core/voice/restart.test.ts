import { resetRateLimits } from "@kaperkunde/security"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer } from "../gateway"
import { decidePermission, withPermission } from "../permissions"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { forgetApprovalWatch } from "./approvals"
import { deviceChannel, forgetChannels, openStream } from "./channel"
import { type FakePhone, signInPhone } from "./fake-phone"
import { newTurnId } from "./ids"
import { forgetVoiceLink } from "./link"
import { BYE_FLUSH_MS } from "./limits"
import { forgetRestart, noteStopping, watchStop } from "./restart"

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const stream = await import("@/app/api/voice/v1/stream/route")
const turns =
  await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route")

const API = "https://alice.pcp.gg/api/voice/v1"
const PUBLIC_URL = "https://alice.pcp.gg"
const VOICE = `vc_${"g".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let sessionToken: string
let client: Client
let events: Array<{ event: string; data: Record<string, unknown> }>

/** What a new process knows: nothing of any call. */
function forgetAll() {
  forgetRestart()
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
}

beforeEach(async () => {
  resetRateLimits()
  forgetAll()
  events = []
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: false })
  const created = await createApiToken(ctx, {
    name: "Session",
    allowAllServers: true,
  })
  sessionToken = created.id
  const server = buildGatewayServer(
    { ...(await resolveApiToken(created.token))!, publicUrl: PUBLIC_URL },
    [],
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  client = new Client({ name: "session", version: "1" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
  forgetAll()
  await cleanup()
})

const phoneOn = (lastEventId: string | null = null) =>
  openStream(
    deviceChannel(ctx.vaultId, phone.tokenId, VOICE),
    {
      send: (event, data) =>
        void events.push({ event, data: data as Record<string, unknown> }),
      close: () => {},
    },
    lastEventId,
    { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false },
  )

async function run(tool: string, args: Record<string, unknown> = {}) {
  const answer = (await client.callTool({
    name: tool === "listen" ? "execute_read" : "execute_write",
    arguments: { tool, arguments: { voice_id: VOICE, ...args } },
  })) as { isError?: boolean; content: Array<{ text: string }> }

  return {
    isError: answer.isError ?? false,
    text: answer.content.map((each) => each.text).join("\n"),
  }
}

const openRoute = () =>
  stream.GET(
    new Request(`${API}/stream?voice_id=${VOICE}`, { headers: phone.headers }),
    { params: Promise.resolve({}) },
  )

describe("PCP stops during a call", () => {
  it("tells the phone, then ends its stream", async () => {
    const response = await openRoute()
    const body = response.text()
    const stopped = Date.now()
    noteStopping()

    expect(await body).toMatch(/event: bye\ndata: \{"reason":"shutdown"\}\n\n$/)
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(BYE_FLUSH_MS - 50)
  })

  it.each([
    ["listen", {}],
    ["ask", { question: "Shall I?" }],
  ])("answers a held %s: the call is not over", async (tool, args) => {
    phoneOn()
    const held = run(tool, args)
    await vi.waitFor(() =>
      expect(events.some((each) => each.event === "listen_state")).toBe(true),
    )
    noteStopping()

    const answer = await held
    expect(answer.isError).toBe(true)
    expect(answer.text).toContain("The call is not over")
  })

  it("takes no line, turn or stream that would be lost with it", async () => {
    phoneOn()
    noteStopping()

    expect((await run("speak", { text: "Hi" })).text).toContain("restarting")
    expect(events.some((each) => each.event === "say")).toBe(false)

    const again = await openRoute()
    expect(again.status).toBe(429)
    expect(await again.json()).toMatchObject({
      error: { code: "paced", retry_after_ms: expect.any(Number) },
    })

    const turn = await turns.POST(
      new Request(`${API}/conversations/${VOICE}/turns`, {
        method: "POST",
        headers: { ...phone.headers, "content-type": "application/json" },
        body: JSON.stringify({
          turn_id: newTurnId(),
          n: 1,
          at: new Date().toISOString(),
          lang: "en",
          heard: "Yes",
          typed: false,
          go_ahead: false,
          local: [],
          handled_locally: false,
          interrupted: null,
          answer_to: null,
          option_id: null,
          session_id: null,
          session_attached: false,
        }),
      }),
      { params: Promise.resolve({ voice_id: VOICE }) },
    )
    expect(turn.status).toBe(429)
  })
})

describe("PCP is back", () => {
  it("lets a session that calls first wait for the phone", async () => {
    watchStop()
    const spoken = run("speak", { text: "Here it is." })
    await new Promise((done) => setTimeout(done, 300))
    phoneOn("old-epoch:12")

    expect((await spoken).isError).toBe(false)
    expect(events.filter((each) => each.event === "say")).toHaveLength(1)
  })

  const askOwner = (name: string) =>
    withPermission({ ctx, tokenId: sessionToken, publicUrl: PUBLIC_URL }, {
      kind: "register",
      input: { name, url: `https://${name}.example/mcp`, auth: "none" },
    } as never)

  it("shows again what its session still waits for, once", async () => {
    await askOwner("first")
    await askOwner("second")
    const [first, second] = await db().permissionRequest.findMany({
      orderBy: { createdAt: "asc" },
    })
    await decidePermission(ctx, first!.id, "decline", { publicUrl: PUBLIC_URL })

    phoneOn("old-epoch:12")
    await run("speak", { text: "Back." })
    await run("speak", { text: "Still here." })

    const cards = () => events.filter((each) => each.event === "approval")
    await vi.waitFor(() => expect(cards()).toHaveLength(1))
    expect(cards()[0]!.data).toMatchObject({
      request_id: second!.id,
      asker: "unknown",
      facts: expect.any(Object),
    })

    await decidePermission(ctx, second!.id, "decline", {
      publicUrl: PUBLIC_URL,
    })
    expect(events.at(-1)).toMatchObject({
      event: "approval_done",
      data: { request_id: second!.id, outcome: "declined" },
    })
  })

  it("shows nothing old in a call that is new", async () => {
    await askOwner("first")
    phoneOn()
    await run("speak", { text: "Hello." })
    await new Promise((done) => setTimeout(done, 200))

    expect(events.some((each) => each.event === "approval")).toBe(false)
  })
})
