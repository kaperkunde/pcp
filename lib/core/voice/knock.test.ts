import { generateKeyPairSync, type KeyObject, sign } from "node:crypto"

import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, revokeApiToken } from "../api-tokens"
import { createBrowserServer } from "../browser/server"
import type { VaultContext } from "../context"
import { db } from "../db"
import { createEndpoint } from "../endpoints"
import {
  decidePermission,
  defaultExecutor,
  getPermissionView,
  type PermissionAsk,
  withPermission,
} from "../permissions"
import { readRequestLog } from "../request-log"
import { createSecret } from "../secrets"
import { createServer, getServer, updateServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { saveWrapperByOwner } from "../wrappers/admin"
import { forgetApprovalWatch, watchApprovals } from "./approvals"
import {
  type Approval,
  deviceChannel,
  forgetChannels,
  openStream,
  speakerChannel,
} from "./channel"
import { FAKE_PUBLIC_URL, type FakePhone, signInPhone } from "./fake-phone"
import { KNOCK_RATE } from "./limits"
import { forgetVoiceLink } from "./link"

// A knock on the owner's phone, as the phone's requests meet it: what makes
// PCP trust one, what it approves, and everything that it does not.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const { POST } =
  await import("@/app/api/voice/v1/permissions/[request_id]/knock/route")
const trustRoute = await import("@/app/api/voice/v1/device/knock/route")
const { GET: hello } = await import("@/app/api/voice/v1/hello/route")

const VOICE = `vc_${"k".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let session: { id: string; token: string }
let serverId: string
let events: Array<{ event: string; data: unknown }>
let key: { publicKey: string; privateKey: KeyObject }

function newKey() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const { x, y } = pair.publicKey.export({ format: "jwk" })
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, "base64url"),
    Buffer.from(y!, "base64url"),
  ])
  return { publicKey: point.toString("base64"), privateKey: pair.privateKey }
}

function forget() {
  resetRateLimits()
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
}

beforeEach(async () => {
  forget()
  vi.useFakeTimers({ toFake: ["Date"] })
  ;({ cleanup } = await scratchDatabase())
  vi.spyOn(defaultExecutor, "callTool").mockResolvedValue({
    content: [{ type: "text", text: "done" }],
  })
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { name: "Ada's iPhone" })
  session = await createApiToken(ctx, { name: "Chat", allowAllServers: true })
  ;({ id: serverId } = await createServer(ctx, {
    name: "Post",
    url: "https://post.example/mcp",
    authType: "none",
  }))
  key = newKey()
  events = []
  watchApprovals()
  openStream(
    deviceChannel(ctx.vaultId, phone.tokenId, VOICE),
    {
      send: (event, data) => void events.push({ event, data }),
      close: () => {},
    },
    null,
    { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false },
  )
  speakerChannel(ctx.vaultId, session.id, VOICE)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  forget()
  await cleanup()
})

const at = (path: string, init: RequestInit = {}, as = phone) =>
  new Request(`${FAKE_PUBLIC_URL}/api/voice/v1/${path}`, {
    ...init,
    headers: as.headers,
  })

const answerOf = async (response: Response) => {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const askTrust = async (publicKey = key.publicKey) =>
  answerOf(
    await trustRoute.PUT(
      at("device/knock", {
        method: "PUT",
        body: JSON.stringify({ public_key: publicKey }),
      }),
      { params: Promise.resolve({}) },
    ),
  )

const knockState = async () =>
  (await answerOf(await hello(at("hello"), { params: Promise.resolve({}) })))
    .body.device.knock

const requestIn = (url: string) => url.split("/").at(-1)!

const answer = (id: string, decision: "allow_once" | "decline") =>
  decidePermission(ctx, id, decision, { publicUrl: FAKE_PUBLIC_URL })

async function trust() {
  const { body } = await askTrust()
  await answer(requestIn(body.url), "allow_once")
}

const postcard = async (
  args: Record<string, unknown> = { to: "Ada" },
  over = {},
): Promise<PermissionAsk> => ({
  kind: "call",
  server: (await getServer(ctx, serverId))!,
  tool: { name: "delete_postcard" },
  args,
  ...over,
})

/** The session asks; what the phone was sent of it, read out by now. */
async function asked(ask?: PermissionAsk): Promise<Approval> {
  const before = events.length
  await withPermission(
    { ctx, tokenId: session.id, publicUrl: FAKE_PUBLIC_URL },
    ask ?? (await postcard()),
  )
  vi.setSystemTime(Date.now() + 15_000)
  return events.slice(before).find((each) => each.event === "approval")!
    .data as Approval
}

const signed = (id: string, revision: string, by = key.privateKey) =>
  sign("sha256", Buffer.from(`pcp-knock-1\n${id}\n${revision}`), by).toString(
    "base64",
  )

const knock = async (
  { request_id: id, revision }: Pick<Approval, "request_id" | "revision">,
  { signature = signed(id, revision), as = phone } = {},
) =>
  answerOf(
    await POST(
      at(
        `permissions/${id}/knock`,
        { method: "POST", body: JSON.stringify({ revision, signature }) },
        as,
      ),
      { params: Promise.resolve({ request_id: id }) },
    ),
  )

const statusOf = async (id: string) =>
  (await db().permissionRequest.findUniqueOrThrow({ where: { id } })).status

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
})

describe("the owner's trust", () => {
  it("is asked on PCP's page, kept on a yes, and approves nothing else", async () => {
    const waiting = await asked()
    expect(await knockState()).toBe("ask")

    const { status, body } = await askTrust()
    expect(status).toBe(200)
    expect(body).toEqual({
      knock: "ask",
      url: expect.stringMatching(/^https?:\/\/[^/]+\/permissions\/[\w-]+$/),
    })
    expect(await knockState()).toBe("ask")
    const id = requestIn(body.url)
    const view = await getPermissionView(ctx, id, {
      publicUrl: FAKE_PUBLIC_URL,
    })
    expect(view?.title).toBe(`Let knocks on "Ada's iPhone" approve requests?`)
    expect(view?.decisions.map(({ value }) => value)).toEqual([
      "allow_once",
      "decline",
    ])

    await answer(id, "allow_once")
    expect(await knockState()).toBe("on")
    expect(await statusOf(waiting.request_id)).toBe("pending")
    expect(await askTrust()).toEqual({
      status: 200,
      body: { knock: "on", url: null },
    })
    // Sealed: a copy of the database has no key to swap for another.
    const { knockKey } = await db().apiToken.findUniqueOrThrow({
      where: { id: phone.tokenId },
    })
    expect(Buffer.from(knockKey!).toString("latin1")).not.toContain(
      key.publicKey,
    )
    // Never as something to read out, or to knock on.
    expect(
      events.filter(
        ({ event, data }) =>
          event === "approval" && (data as Approval).request_id === id,
      ),
    ).toEqual([])
  })

  it("is one request while it waits, for the newest key", async () => {
    const first = await askTrust()
    const older = key
    key = newKey()
    const second = await askTrust()

    expect(second.body.url).toBe(first.body.url)
    await answer(requestIn(second.body.url), "allow_once")
    const approval = await asked()
    expect(
      await knock(approval, {
        signature: signed(
          approval.request_id,
          approval.revision,
          older.privateKey,
        ),
      }),
    ).toMatchObject(refused(403, "forbidden"))
    expect((await knock(approval)).status).toBe(204)
  })

  it("remembers a no, and may be asked again", async () => {
    await answer(requestIn((await askTrust()).body.url), "decline")
    expect(await knockState()).toBe("off")
    expect(await knock(await asked())).toMatchObject(refused(403, "forbidden"))

    await trust()
    expect(await knockState()).toBe("on")
  })

  it("ends as the phone says, with the request for it", async () => {
    await trust()
    const older = key
    key = newKey()
    const { body } = await askTrust()

    const gone = await trustRoute.DELETE(
      at("device/knock", { method: "DELETE" }),
      { params: Promise.resolve({}) },
    )
    expect(gone.status).toBe(204)
    expect(await knockState()).toBe("off")
    await answer(requestIn(body.url), "allow_once")
    expect(await knockState()).toBe("off")
    key = older
    expect(await knock(await asked())).toMatchObject(refused(403, "forbidden"))
  })

  it("ends with the token", async () => {
    await trust()
    const approval = await asked()
    await revokeApiToken(ctx, phone.tokenId)

    expect(await knock(approval)).toMatchObject(refused(401, "unauthorized"))
    expect(
      await db().apiToken.findUniqueOrThrow({ where: { id: phone.tokenId } }),
    ).toMatchObject({ knockKey: null })
  })

  it("takes no other kind of key", async () => {
    const off = Buffer.from(key.publicKey, "base64")
    off[64]! ^= 1

    for (const bad of ["", "AAAA", off.toString("base64")]) {
      expect(await askTrust(bad)).toMatchObject(refused(400, "validation"))
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("is never approved with a knock", async () => {
    await trust()
    key = { ...newKey(), privateKey: key.privateKey }
    const id = requestIn((await askTrust()).body.url)

    expect(await knock({ request_id: id, revision: "x" })).toMatchObject(
      refused(404, "not_found"),
    )
    expect(await statusOf(id)).toBe("pending")
  })
})

describe("a knock", () => {
  beforeEach(trust)

  it("approves a deletion it was read, once, with no standing rule", async () => {
    const approval = await asked()
    expect(approval).toMatchObject({
      knock: true,
      revision: expect.any(String),
      facts: {
        text: 'Use the tool "delete postcard" of "Post", which can delete or change things for good. Its values: to: "Ada".',
        more: false,
      },
    })

    expect(await knock(approval)).toEqual({ status: 204, body: null })
    await vi.waitFor(async () =>
      expect(await statusOf(approval.request_id)).toBe("executed"),
    )
    expect(defaultExecutor.callTool).toHaveBeenCalledTimes(1)
    expect(
      events.filter(({ event }) => event === "approval_done").at(-1)?.data,
    ).toMatchObject({ request_id: approval.request_id, outcome: "allowed" })
    expect(await db().vaultToolAccess.count()).toBe(0)
    expect(await db().apiTokenToolAccess.count()).toBe(0)
    expect(
      await getPermissionView(ctx, approval.request_id, {
        publicUrl: FAKE_PUBLIC_URL,
      }),
    ).toMatchObject({
      decidedBy: "owner",
      knockedOn: { name: "Ada's iPhone" },
    })
    const { entries } = await readRequestLog(ctx, {})
    expect(entries).toContainEqual(
      expect.objectContaining({
        tool: "knock",
        tokenId: phone.tokenId,
        request: approval.request_id,
      }),
    )

    // The same knock again finds nothing to approve.
    expect(await knock(approval)).toMatchObject(refused(404, "not_found"))
    expect(defaultExecutor.callTool).toHaveBeenCalledTimes(1)
  })

  it("is told what a wrapper's program may call", async () => {
    const approval = await asked(await lookup(["send"]))

    expect(approval.facts?.text).toContain(
      'Its program may call the tool "send" of "Things", which can change things.',
    )
    expect(approval.knock).toBe(true)
  })

  it("shares a memory as it was asked", async () => {
    const approval = await asked({
      kind: "memory_share",
      input: { path: "units.md", text: "Metric units.", always: true },
    })
    expect(approval.facts?.text).toContain("Read in every conversation.")

    expect((await knock(approval)).status).toBe(204)
    expect(await db().memory.findMany()).toMatchObject([
      { visibility: "shared", always: true },
    ])
  })

  it("is refused with a wrong signature, or one for another request", async () => {
    const approval = await asked()
    const other = await asked(await postcard({ to: "Bob" }))

    for (const signature of [
      "AAAA",
      signed(approval.request_id, approval.revision, newKey().privateKey),
      signed(other.request_id, approval.revision),
      signed(approval.request_id, other.revision),
    ]) {
      expect(await knock(approval, { signature })).toMatchObject(
        refused(403, "forbidden"),
      )
    }
    expect(await statusOf(approval.request_id)).toBe("pending")
  })

  it("approves nothing on another phone, nor what this one was not sent", async () => {
    const approval = await asked()
    const other = await signInPhone(ctx, { name: "Other" })
    expect(await knock(approval, { as: other })).toMatchObject(
      refused(403, "forbidden"),
    )

    const apart = await createApiToken(ctx, {
      name: "Elsewhere",
      allowAllServers: true,
    })
    for (const tokenId of [apart.id, phone.tokenId]) {
      await withPermission(
        { ctx, tokenId, publicUrl: FAKE_PUBLIC_URL },
        await postcard(),
      )
      const { id } = await db().permissionRequest.findFirstOrThrow({
        where: { tokenId, kind: "call" },
      })
      expect(
        await knock({ request_id: id, revision: approval.revision }),
      ).toMatchObject(refused(404, "not_found"))
      expect(await statusOf(id)).toBe("pending")
    }
  })

  it("is refused before the request can have been read out", async () => {
    const approval = await asked()
    vi.setSystemTime(Date.now() - 14_900)

    expect(await knock(approval)).toMatchObject(refused(403, "forbidden"))
    expect(await statusOf(approval.request_id)).toBe("pending")
  })

  it("is refused once what was read out is no longer what is asked", async () => {
    const approval = await asked()
    await updateServer(ctx, serverId, {
      name: "Bank",
      url: "https://post.example/mcp",
      authType: "none",
    })

    expect(await knock(approval)).toMatchObject(refused(409, "conflict"))
    expect(await statusOf(approval.request_id)).toBe("pending")
  })

  it("has to be on the newest version, which has to be read out anew", async () => {
    const note = (text: string): PermissionAsk => ({
      kind: "note_change",
      input: {
        target: "server",
        id: serverId,
        name: "Post",
        note: text,
        via: "update_endpoint",
        basis: null,
        shown: { title: "Save a note on Post?", lines: [], warning: null },
      } as never,
    })
    const first = await asked(note("Stamps are in the drawer."))
    const second = await asked(note("Stamps are gone."))
    expect(second.request_id).toBe(first.request_id)
    expect(second.revision).not.toBe(first.revision)

    expect(await knock(first)).toMatchObject(refused(409, "conflict"))
    vi.setSystemTime(Date.now() - 14_900)
    expect(await knock(second)).toMatchObject(refused(403, "forbidden"))
  })

  it("is paced", async () => {
    const approval = { request_id: "none", revision: "r" }
    for (let i = 0; i < KNOCK_RATE.max; i++) {
      expect((await knock(approval)).status).toBe(404)
    }
    expect(await knock(approval)).toMatchObject(refused(429, "paced"))
  })
})

/** A wrapper's call, its program free to call these endpoint operations. */
async function lookup(operations: string[]): Promise<PermissionAsk> {
  const operation = (name: string, method: string) => ({
    [`/${name}`]: {
      [method]: {
        operationId: name,
        summary: name,
        responses: { "200": { description: "ok" } },
      },
    },
  })
  await createEndpoint(ctx, {
    name: "Things",
    specSource: "upload",
    specText: JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Things", version: "1" },
      servers: [{ url: "https://things.example" }],
      paths: {
        ...operation("send", "post"),
        ...operation("echo", "get"),
        ...operation("count", "get"),
        ...operation("drop", "delete"),
      },
    }),
    readOnly: false,
    authType: "none",
  })
  const { id } = await saveWrapperByOwner(ctx, null, {
    name: "Lookup",
    tools: [
      {
        name: "greet",
        description: "Says hello.",
        inputSchema: {
          type: "object",
          properties: { word: { type: "string" } },
        },
        program: "return args.word",
        calls: operations.map((each) => `things/${each}`),
      },
    ],
  })

  return {
    kind: "call",
    server: (await getServer(ctx, id))!,
    tool: { name: "greet" },
    args: { word: "hi" },
  }
}

describe("what a knock does not answer", () => {
  beforeEach(trust)

  const needsPage = async (ask: PermissionAsk) => {
    const approval = await asked(ask)
    expect(approval.knock, approval.facts?.text).toBe(false)
    expect(await knock(approval)).toMatchObject({
      status: 403,
      body: {
        error: {
          code: "forbidden",
          url: expect.stringContaining(`/permissions/${approval.request_id}`),
        },
      },
    })
    expect(await statusOf(approval.request_id)).toBe("pending")
  }

  it("is what was cut short or left for the page", async () => {
    await needsPage(await postcard({ to: "Ada", text: "x".repeat(200) }))
    await needsPage(await postcard({ file: { $result: "r1" } }))
    await needsPage(
      await postcard({ text: "[kept: r1]" }, { restoreKept: true }),
    )
  })

  it("is a change to something named only by a code, or written out as one", async () => {
    await needsPage(await postcard({ postcard_id: 4711 }))
    await needsPage(await postcard({ ids: ["AAMkAGVmMDEzMTM4"] }))
    await needsPage(
      await postcard({ card: "0b9f3c1e-7d1a-4a53-9a51-5d0c6f0b8a11" }),
    )
    await needsPage(await postcard({ to: "Ada\u202E" }))
    expect(
      (await asked(await postcard({ calendar_id: "ada@example.com" }))).knock,
    ).toBe(true)
  })

  it("is a wrapper's call whose calls cannot all be said", async () => {
    const wrapper = await lookup(["send", "echo", "count", "drop"])
    await needsPage(wrapper)
  })

  it("is a browser action on an element or a place with no name", async () => {
    const { id } = await createBrowserServer(ctx)
    const on = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<PermissionAsk> => ({
      kind: "call",
      server: (await getServer(ctx, id))!,
      tool: { name },
      args: { tab: "t1", ...args },
    })
    const button = { role: "button", name: "Buy" }

    await needsPage(await on("click", { ref: "e12" }))
    await needsPage(await on("click", { x: 10, y: 20 }))
    await needsPage(await on("type", { ref: "e3", text: "hello" }))
    await needsPage(await on("drag", { target: button, to_ref: "e4" }))
    await needsPage(await on("press_key", { key: "Enter" }))
    await needsPage(await on("handle_dialog", { action: "accept" }))
    // Another server's refs and coordinates say no more.
    await needsPage(await postcard({ element: "Buy", ref: "e12" }))
    await needsPage(await postcard({ coordinate: [10, 20] }))

    const named = await asked(await on("click", { target: button }))
    expect(named.facts?.text).toContain('"Buy"')
    expect(named.knock).toBe(true)
  })

  it("is a secret at a site it was never typed at", async () => {
    await createSecret(ctx, { name: "Bank", value: "hunter22" })
    await needsPage({
      kind: "secret_use",
      input: {
        serverId,
        tabId: "t1",
        secretName: "Bank",
        origin: "https://bank.example",
        field: "Password",
        title: "Sign in",
        url: "https://bank.example/login",
      } as never,
    })
  })

  it("is one where something is typed or chosen", async () => {
    await needsPage({
      kind: "secret_request",
      input: {
        serverId: null,
        name: "Shop",
        kind: "text",
        purpose: "To sign in",
        origins: [],
      } as never,
    })
    await needsPage({
      kind: "access",
      input: {
        levels: [{ serverId, tool: "delete_postcard", access: "allowed" }],
      },
    })
    await needsPage({
      kind: "limits_change",
      input: {
        serverId,
        serverName: "Post",
        gateClass: "mcp",
        basis: "b",
        serverSlug: "post",
        note: "",
        proposed: {},
        before: {},
      } as never,
    })
  })
})

it("is no assistant's: neither route takes its token", async () => {
  await trust()
  const approval = await asked()
  const as = {
    ...phone,
    headers: { ...phone.headers, authorization: `Bearer ${session.token}` },
  }

  expect(await knock(approval, { as })).toMatchObject(
    refused(403, "not_voice_device"),
  )
  const trustAnswer = await trustRoute.PUT(
    at(
      "device/knock",
      {
        method: "PUT",
        body: JSON.stringify({ public_key: newKey().publicKey }),
      },
      as,
    ),
    { params: Promise.resolve({}) },
  )
  expect(trustAnswer.status).toBe(403)
  expect(await statusOf(approval.request_id)).toBe("pending")
})
