import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import { storeTools } from "../catalogue"
import type { RunAsk } from "../code/declared"
import type { VaultContext } from "../context"
import { db } from "../db"
import { loadGatewayServers, type GatewayScope } from "../gateway"
import { startTestApi, type TestApi } from "../openapi/test-api"
import {
  decidePermission,
  getPermissionView,
  readSpokenRequest,
  withPermission,
  type PermissionExecutor,
} from "../permissions"
import { createSecret } from "../secrets"
import { getServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { syncServerTools } from "../upstream"
import { setupVault } from "../vault"
import { createMailAccount, updateMailAccount } from "./accounts"
import { createFakeJmap, type FakeJmap } from "./fake-jmap"
import { mailTools } from "./tools"

// Every request to send or draft an email names the address it goes from,
// and the email then goes from that address or not at all: asked and allowed
// through permissions.ts, sent to an in-memory JMAP server on 127.0.0.1.

const PUBLIC = { publicUrl: "http://localhost:3000" }
const EMAIL = { to: ["grace@example.com"], subject: "Hi", text: "Hello" }

let cleanup: () => Promise<void>
let ctx: VaultContext
let api: TestApi
let fake: FakeJmap
let scope: GatewayScope
let secretId: string
let down: boolean

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: secretId } = await createSecret(ctx, {
    name: "Mail password",
    value: "app-password-1234",
  }))
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
  })
  scope = { ...(await resolveApiToken(token))!, ...PUBLIC }
  down = false
  useJmap()
  api = await startTestApi((request, res) => {
    const answer = down ? null : fake.handle(request)
    res.statusCode = answer?.status ?? 500
    res.setHeader("content-type", answer?.type ?? "text/plain")
    res.end(answer?.body ?? "")
  })
})

afterEach(async () => {
  await api.close()
  await cleanup()
})

function useJmap(options: { submission?: boolean } = {}) {
  fake = createFakeJmap({ authorize: () => true, ...options })
  fake.identities.push({
    id: "ident-2",
    name: "",
    email: "engine@example.com",
  })
}

function jmapInput(from?: string) {
  return {
    name: "Mail",
    url: `${api.origin}/jmap/session`,
    readOnly: false,
    authType: "basic" as const,
    authUsername: "ada@example.com",
    authSecretId: secretId,
    ...(from ? { mailFrom: from } : {}),
  }
}

async function jmap(from?: string) {
  const { id } = await createMailAccount(ctx, {
    protocol: "jmap",
    ...jmapInput(from),
  })
  await syncServerTools(ctx, await getServer(ctx, id), PUBLIC)
  return id
}

function imapInput(from?: string) {
  return {
    name: "Post",
    url: "imaps://mail.example.com",
    smtpUrl: "smtps://mail.example.com",
    readOnly: false,
    authType: "basic" as const,
    authUsername: "ada@example.com",
    authSecretId: secretId,
    ...(from ? { mailFrom: from } : {}),
  }
}

async function imap(from?: string) {
  const { id } = await createMailAccount(ctx, {
    protocol: "imap",
    ...imapInput(from),
  })
  await storeTools(
    ctx,
    id,
    mailTools({ kind: "imap", readOnly: false, canSend: true }),
  )
  return id
}

/** Asks the owner about the call; the request's page, and its answer. */
async function ask(
  serverId: string,
  tool: string,
  args: Record<string, unknown> = EMAIL,
) {
  const server = (await loadGatewayServers(scope)).find(
    (each) => each.id === serverId,
  )!
  await withPermission(scope, {
    kind: "call",
    server,
    tool: { name: tool },
    args,
  })
  return page()
}

async function page() {
  const { id } = await db().permissionRequest.findFirstOrThrow({
    where: { status: "pending" },
  })
  return (await getPermissionView(ctx, id, PUBLIC))!
}

const fromLines = (view: { lines: string[] }) =>
  view.lines.filter((line) => line.startsWith("From:"))

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content.map((part) => part.text ?? "").join("")
}

describe("a request to send from a JMAP account", () => {
  it("names the account's default, which the email then goes from", async () => {
    const view = await ask(await jmap(), "send_email")

    expect(fromLines(view)).toEqual(["From: ada@example.com (Ada Lovelace)"])
    expect(view.warning).toBeNull()

    // Another default by the time the owner answers changes nothing.
    fake.identities.reverse()
    await decidePermission(ctx, view.id, "allow_once", PUBLIC)
    expect(fake.sent).toMatchObject([{ identityId: "ident-1" }])
  })

  it("names the address the owner set, and that of an identity passed", async () => {
    const set = await ask(await jmap("engine@example.com"), "send_email")
    expect(fromLines(set)).toEqual(["From: engine@example.com"])
    await decidePermission(ctx, set.id, "allow_once", PUBLIC)

    const named = await ask(set.serverId!, "send_email", {
      ...EMAIL,
      identity: "ident-1",
    })
    expect(fromLines(named)).toEqual(["From: ada@example.com (Ada Lovelace)"])
    await decidePermission(ctx, named.id, "allow_once", PUBLIC)

    expect(fake.sent.map((each) => each.identityId)).toEqual([
      "ident-2",
      "ident-1",
    ])
  })

  it("sends nothing once the identity shown is gone", async () => {
    const view = await ask(await jmap(), "send_email")
    fake.identities.shift()
    const answer = await decidePermission(ctx, view.id, "allow_once", PUBLIC)

    expect(textOf(answer)).toContain("No identity with that id")
    expect(fake.sent).toEqual([])
  })

  it("warns when PCP cannot tell, and fills it in when asked again", async () => {
    const id = await jmap()
    down = true
    const unknown = await ask(id, "send_email")

    expect(fromLines(unknown)).toEqual([expect.stringContaining("not known")])
    expect(unknown.warning).toContain("could not tell which address")
    // Nobody can judge it by ear, so a knock does not allow it.
    const spoken = await readSpokenRequest(ctx, unknown.id, PUBLIC.publicUrl)
    expect(spoken).toMatchObject({ knock: false, facts: { more: true } })

    down = false
    const known = await ask(id, "send_email")
    expect(known.id).toBe(unknown.id)
    expect(fromLines(known)).toEqual(["From: ada@example.com (Ada Lovelace)"])
    expect(known.warning).toBeNull()
  })

  it("tells an unknown identity from a known one", async () => {
    const view = await ask(await jmap(), "send_email", {
      ...EMAIL,
      identity: "nobody",
    })
    expect(fromLines(view)).toEqual([expect.stringContaining("not known")])
  })

  it("is said to the owner's phone", async () => {
    const view = await ask(await jmap(), "send_email")
    const spoken = await readSpokenRequest(ctx, view.id, PUBLIC.publicUrl)

    expect(spoken?.facts?.text).toContain(
      'It goes from "ada@example.com", named "Ada Lovelace".',
    )
    expect(spoken?.knock).toBe(true)
  })

  it("keeps the address encrypted", async () => {
    const { id } = await ask(await jmap(), "send_email")
    const row = await db().permissionRequest.findUniqueOrThrow({
      where: { id },
    })
    expect(Buffer.from(row.sendersCiphertext!).toString("latin1")).not.toMatch(
      /ada@/,
    )
  })
})

describe("a request to draft", () => {
  it("names the identity, or the From address of an account that cannot send", async () => {
    const draft = await ask(await jmap(), "create_draft")
    expect(fromLines(draft)).toEqual(["From: ada@example.com (Ada Lovelace)"])
    await decidePermission(ctx, draft.id, "decline", PUBLIC)

    useJmap({ submission: false })
    const set = await ask(await jmap("desk@example.com"), "create_draft")
    expect(fromLines(set)).toEqual(["From: desk@example.com"])
    await decidePermission(ctx, set.id, "decline", PUBLIC)

    const none = await ask(await jmap(), "create_draft")
    expect(fromLines(none)).toEqual([expect.stringContaining("no address")])
  })
})

describe("a request on an IMAP account", () => {
  it("names its From address or user name, for an email and a draft", async () => {
    const view = await ask(await imap(), "send_email")
    expect(fromLines(view)).toEqual(["From: ada@example.com"])
    await decidePermission(ctx, view.id, "decline", PUBLIC)

    const draft = await ask(await imap("desk@example.com"), "create_draft")
    expect(fromLines(draft)).toEqual(["From: desk@example.com"])
  })

  it("sends nothing once the account's address is another", async () => {
    const calls: string[] = []
    const executor: PermissionExecutor = {
      callTool: async (_ctx, _server, tool) => {
        calls.push(tool)
        return { content: [{ type: "text", text: "sent" }] }
      },
      syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
    }
    const id = await imap()
    const view = await ask(id, "send_email")
    await updateMailAccount(ctx, id, imapInput("desk@example.com"))
    const answer = await decidePermission(
      ctx,
      view.id,
      "allow_once",
      PUBLIC,
      executor,
    )

    expect(textOf(answer)).toContain("no longer sends from the address")
    expect(calls).toEqual([])

    const again = await ask(id, "send_email")
    expect(fromLines(again)).toEqual(["From: desk@example.com"])
    await decidePermission(ctx, again.id, "allow_once", PUBLIC, executor)
    expect(calls).toEqual(["send_email"])
  })
})

it("names no sender for a tool that writes no email", async () => {
  const view = await ask(await jmap(), "delete_email", { id: "e1" })
  expect(fromLines(view)).toEqual([])
})

it("names the sender of each email a run declares", async () => {
  const [one, two] = [await jmap(), await imap()]
  const entry = { tier: "write" as const, tool: "send_email", times: 1 }
  const input: RunAsk = {
    entry: "run_write",
    tier: "write",
    language: "javascript",
    code: "return 1",
    declared: [],
    asked: [
      { ...entry, serverId: one, slug: "mail", serverName: "Mail", args: null },
      {
        ...entry,
        serverId: one,
        slug: "mail",
        serverName: "Mail",
        args: { identity: "ident-2" },
      },
      { ...entry, serverId: two, slug: "post", serverName: "Post", args: null },
    ],
  }
  await withPermission(scope, { kind: "run", input })

  expect(
    (await page()).lines.filter((line) => line.includes("goes from")),
  ).toEqual([
    "mail/send_email goes from: ada@example.com (Ada Lovelace); the program may name another of the account's identities",
    "mail/send_email goes from: engine@example.com",
    "post/send_email goes from: ada@example.com",
  ])
})
