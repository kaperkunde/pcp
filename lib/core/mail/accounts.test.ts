import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { afterAnswerScope } from "../after-answer"
import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { updateEndpoint } from "../endpoints"
import { buildInstructions, loadGatewayServers } from "../gateway"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { runCall } from "../permissions"
import { createSecret, deleteSecret, listSecrets } from "../secrets"
import { deleteServer, getServer, listServers, updateServer } from "../servers"
import { writeServer } from "../server-meta"
import { scratchDatabase } from "../test-db"
import {
  keepBytes,
  keepResult,
  openResult,
  readResult,
  resultKeeper,
  resultKeepers,
  resultOpener,
} from "../tool-results"
import { callServerTool, syncServerTools } from "../upstream"
import { setupVault } from "../vault"
import { callMailTool, createMailAccount, updateMailAccount } from "./accounts"
import { clearMailDiagnostics, mailDiagnostics } from "./diagnostics"
import { createFakeJmap, type FakeJmap } from "./fake-jmap"
import { closeMailSessions, mailSessionCount } from "./imap-pool"
import { throttleOf } from "../throttle-signal"
import type { ImapClientLike, ImapDeps } from "./imap"

/** A refusal PCP wrote, with its code: nothing was done. */
const refused = (code: string) => ({
  isError: true,
  _meta: { "gg.pcp/error": { code } },
})

// Mail accounts end to end in the core: created by the owner, read and
// called through upstream.ts like any server, against an in-memory JMAP
// server on 127.0.0.1.

const PASSWORD = "app-password-1234"
const BASIC = `Basic ${Buffer.from(`ada@example.com:${PASSWORD}`).toString("base64")}`
const PUBLIC = { publicUrl: "http://localhost:3000" }

let cleanup: () => Promise<void>
let ctx: VaultContext
let api: TestApi
let fake: FakeJmap
let secretId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: secretId } = await createSecret(ctx, {
    name: "Mail password",
    value: PASSWORD,
  }))
  fake = createFakeJmap({
    authorize: (header) => header === BASIC || header === "Bearer token-1",
  })
  api = await startTestApi((request, res) => {
    const answer = fake.handle(request)
    res.statusCode = answer?.status ?? 404
    res.setHeader("content-type", answer?.type ?? "text/plain")
    res.end(answer?.body ?? "")
  })
})

afterEach(async () => {
  await api.close()
  await cleanup()
})

async function account(
  overrides: Partial<Parameters<typeof createMailAccount>[1]> = {},
) {
  const { id } = await createMailAccount(ctx, {
    protocol: "jmap",
    name: "Mail",
    url: `${api.origin}/jmap/session`,
    readOnly: false,
    authType: "basic",
    authUsername: "ada@example.com",
    authSecretId: secretId,
    ...overrides,
  })
  return id
}

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content.map((part) => part.text ?? "").join("")
}

describe("adding an account", () => {
  it("reads the session, keeps what it said, and lists the tools", async () => {
    const id = await account()
    const sync = await syncServerTools(ctx, await getServer(ctx, id), PUBLIC)

    expect(sync).toEqual({ status: "ok", message: "", toolCount: 16 })
    const row = await getServer(ctx, id)
    expect(row).toMatchObject({
      kind: "jmap",
      status: "ok",
      mailApiUrl: `${api.origin}/jmap/api`,
      mailUploadUrl: `${api.origin}/jmap/upload/{accountId}`,
      mailAccountId: "acct-1",
      mailSubmission: true,
    })
    expect(fake.requests[0]!.authorization).toBe(BASIC)

    const [summary] = await listServers(ctx)
    expect(summary).toMatchObject({ kind: "jmap", toolCount: 16 })
    expect((await listSecrets(ctx))[0]!.usedBy).toEqual([{ id, name: "Mail" }])
    await expect(deleteSecret(ctx, secretId)).rejects.toThrow()
  })

  it("refuses a session URL over http:// to a public address, on adding and on changing", async () => {
    await expect(
      account({ url: "http://8.8.8.8/jmap/session" }),
    ).rejects.toThrow(/unencrypted/)
    // A name that does not resolve to a private address is no better.
    await expect(
      account({ url: "http://mail.example.invalid/jmap/session" }),
    ).rejects.toThrow(/unencrypted/)

    const id = await account()
    await expect(
      updateMailAccount(ctx, id, {
        name: "Mail",
        url: "http://8.8.8.8/jmap/session",
        readOnly: false,
        authType: "basic",
        authUsername: "ada@example.com",
        authSecretId: secretId,
      }),
    ).rejects.toThrow(/unencrypted/)
    expect((await getServer(ctx, id)).url).toBe(`${api.origin}/jmap/session`)
  })

  it("offers a read-only account the reading tools only", async () => {
    const id = await account({ readOnly: true })
    const sync = await syncServerTools(ctx, await getServer(ctx, id), PUBLIC)

    expect(sync.toolCount).toBe(7)
    const names = (await getServer(ctx, id)).tools.map((tool) => tool.name)
    expect(names).not.toContain("send_email")
    expect(names).not.toContain("create_draft")
  })

  it("says when the credentials are refused or the server is gone", async () => {
    const { id: wrong } = await createSecret(ctx, {
      name: "Wrong",
      value: "nope-nope",
    })
    const id = await account({ authSecretId: wrong })

    expect(
      await syncServerTools(ctx, await getServer(ctx, id), PUBLIC),
    ).toMatchObject({
      status: "auth_required",
      toolCount: 0,
    })
    expect((await getServer(ctx, id)).statusMessage).toMatch(
      /refused the credentials/,
    )

    const gone = await account({ url: "http://127.0.0.1:9/jmap/session" })
    expect(
      await syncServerTools(ctx, await getServer(ctx, gone), PUBLIC),
    ).toMatchObject({
      status: "error",
    })
  })

  it("checks what the owner typed", async () => {
    await expect(account({ url: "ftp://mail.example.com" })).rejects.toThrow(
      /https/,
    )
    await expect(
      account({
        protocol: "imap",
        url: "imaps://mail.example.com",
        authType: "header",
      }),
    ).rejects.toThrow(/user name and password/)
    await expect(
      account({
        protocol: "imap",
        url: "imaps://mail.example.com",
        smtpUrl: "smtps://mail.example.com",
        authUsername: "ada",
      }),
    ).rejects.toThrow(/From address/)

    const imap = await account({
      protocol: "imap",
      url: "mail.example.com",
      smtpUrl: "smtp://mail.example.com",
    })
    expect(await getServer(ctx, imap)).toMatchObject({
      kind: "imap",
      url: "imaps://mail.example.com:993",
      smtpUrl: "smtp://mail.example.com:587",
    })
  })

  it("is changed in its own settings only", async () => {
    const id = await account()

    await expect(
      updateServer(ctx, id, {
        name: "x",
        url: "https://x.example.com",
        authType: "none",
      }),
    ).rejects.toThrow(/a mail account/)
    await expect(
      updateEndpoint(ctx, id, {
        name: "x",
        specSource: "url",
        specUrl: "https://x.example.com/openapi.json",
        readOnly: false,
        authType: "none",
      }),
    ).rejects.toThrow(/a mail account, not an API endpoint/)
  })

  it("forgets the session when the address changes, and the tokens when OAuth goes", async () => {
    const id = await account({
      authType: "oauth",
      authUsername: null,
      authSecretId: null,
    })
    const tokens = await db().secret.create({
      data: {
        id: "managed",
        vaultId: ctx.vaultId,
        plainName: `oauth/${id}`,
        kind: "oauth",
        ciphertext: Buffer.from("x"),
      },
    })
    await writeServer(ctx, id, {
      oauthTokensId: tokens.id,
      oauthConnectedAt: new Date(),
      mailApiUrl: "x",
      mailUploadUrl: "z",
      mailAccountId: "y",
    })

    expect(
      await updateMailAccount(ctx, id, {
        name: "Mail",
        url: `${api.origin}/jmap/session`,
        readOnly: false,
        authType: "basic",
        authUsername: "ada@example.com",
        authSecretId: secretId,
      }),
    ).toEqual({ reconnect: true })
    const row = await getServer(ctx, id)
    expect(row).toMatchObject({
      oauthTokensId: null,
      oauthConnectedAt: null,
      mailApiUrl: null,
      mailUploadUrl: null,
    })
    expect(
      await db().secret.findUnique({ where: { id: "managed" } }),
    ).toBeNull()
  })
})

describe("an IMAP account's copy in Sent", () => {
  async function imapAccount(
    overrides: Partial<Parameters<typeof createMailAccount>[1]> = {},
  ) {
    return account({
      protocol: "imap",
      url: "imaps://mail.example.com",
      smtpUrl: "smtps://mail.example.com",
      ...overrides,
    })
  }

  const IMAP_INPUT = {
    name: "Mail",
    url: "imaps://mail.example.com",
    smtpUrl: "smtps://mail.example.com",
    readOnly: false,
    authType: "basic" as const,
    authUsername: "ada@example.com",
  }

  it("is the owner's choice, automatic unless they say otherwise", async () => {
    const plain = await imapAccount()
    expect(await getServer(ctx, plain)).toMatchObject({
      mailSaveSent: "auto",
      mailServerFilesSent: null,
    })

    const never = await imapAccount({ mailSaveSent: "never" })
    expect((await getServer(ctx, never)).mailSaveSent).toBe("never")

    await expect(imapAccount({ mailSaveSent: "sometimes" })).rejects.toThrow(
      /copy in Sent/,
    )

    // A JMAP server files its own: nothing is kept for one.
    const jmap = await account({ mailSaveSent: "never" })
    expect((await getServer(ctx, jmap)).mailSaveSent).toBe("auto")
  })

  it("keeps what PCP learned until the server or login changes", async () => {
    const id = await imapAccount({ mailSaveSent: "always" })
    await db().mcpServer.update({
      where: { id },
      data: { mailServerFilesSent: true },
    })

    // Left out of a change, the choice stays; a new name forgets nothing.
    expect(
      await updateMailAccount(ctx, id, {
        ...IMAP_INPUT,
        name: "Gmail",
        authSecretId: secretId,
      }),
    ).toEqual({ reconnect: false })
    expect(await getServer(ctx, id)).toMatchObject({
      name: "Gmail",
      mailSaveSent: "always",
      mailServerFilesSent: true,
    })

    await updateMailAccount(ctx, id, {
      ...IMAP_INPUT,
      smtpUrl: "smtps://smtp.example.com",
      authSecretId: secretId,
      mailSaveSent: "auto",
    })
    expect(await getServer(ctx, id)).toMatchObject({
      mailSaveSent: "auto",
      mailServerFilesSent: null,
    })
  })

  it("looks once the call has answered, and keeps what it found out", async () => {
    const id = await imapAccount()
    const appended: string[] = []
    const client = {
      secureConnection: true,
      capabilities: new Map([["IMAP4rev1", true]]),
      mailbox: { path: "Sent", uidValidity: 8n, exists: 0 },
      async logout() {},
      close() {},
      async noop() {},
      async list() {
        return [
          {
            path: "Sent",
            name: "Sent",
            delimiter: "/",
            parentPath: "",
            flags: new Set<string>(),
            specialUse: "\\Sent",
          },
        ]
      },
      async getMailboxLock(path: string) {
        return { path, release() {} }
      },
      async fetchAll() {
        return []
      },
      async append(path: string) {
        appended.push(path)
        return { uid: 1, uidValidity: 8n }
      },
    }
    const imap: ImapDeps = {
      connect: async () => client as unknown as ImapClientLike,
      smtp: async () => ({
        sendMail: async (mail) => ({
          messageId: mail.messageId,
          accepted: ["charles@example.com"],
          rejected: [],
        }),
        verify: async () => true,
        close() {},
      }),
      compose: async () => Buffer.from("Subject: Hello\r\n\r\nThursday?"),
      sleep: async () => {},
    }
    const row = await getServer(ctx, id)
    const later = afterAnswerScope()

    const result = await later.run(() =>
      callMailTool(
        ctx,
        row,
        "send_email",
        { to: ["charles@example.com"], subject: "Hello", text: "Thursday?" },
        {
          credential: {
            headers: {},
            login: { username: "ada@example.com", password: PASSWORD },
            redact: [PASSWORD],
          },
          imap,
        },
      ),
    )

    expect(result.structuredContent).toMatchObject({
      sent: { savedTo: "pending" },
    })
    expect(appended).toEqual([])

    await later.drain()
    expect(appended).toEqual(["Sent"])
    expect((await getServer(ctx, id)).mailServerFilesSent).toBe(false)
  })
})

describe("calling its tools", () => {
  async function ready(overrides?: Parameters<typeof account>[0]) {
    const id = await account(overrides)
    await syncServerTools(ctx, await getServer(ctx, id), PUBLIC)
    return getServer(ctx, id)
  }

  it("answers with JSON and structured content, with the password nowhere in it", async () => {
    const server = await ready()
    const result = await callServerTool(
      ctx,
      server,
      "search_emails",
      { limit: 2 },
      PUBLIC,
    )

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ total: 3, offset: 0 })
    expect(
      (result.structuredContent as { emails: unknown[] }).emails,
    ).toHaveLength(2)
    expect(JSON.stringify(result)).not.toContain(PASSWORD)
    expect(fake.requests.at(-1)!.authorization).toBe(BASIC)
  })

  it("keeps a long body whole for read_result", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const keep = resultKeeper(ctx, tokenId)

    const result = await callServerTool(
      ctx,
      server,
      "get_email",
      { id: "e3" },
      { ...PUBLIC, keep },
    )
    const body = (
      result.structuredContent as {
        body: {
          text: string
          truncated: boolean
          result: { $result: string; length: number; type: string }
        }
      }
    ).body

    expect(body.truncated).toBe(true)
    expect(body.text).toHaveLength(20_000)
    expect(body.result.type).toBe("text/plain")
    const whole = await readResult(ctx, {
      tokenId,
      id: body.result.$result,
      offset: body.result.length - 14,
    })
    expect(whole.text).toBe("Yours, Charles")
  })

  it("keeps an attachment of any kind for the token, and shows a text one's start", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const keepers = resultKeepers(ctx, tokenId)
    const options = { ...PUBLIC, keep: keepers.text, keepBytes: keepers.bytes }

    const csv = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-csv" },
      options,
    )
    expect(csv.structuredContent).toMatchObject({
      name: "parts.csv",
      text: "part,count\ncog,42\n",
      truncated: false,
      result: { type: "text/csv; charset=utf-8", size: 18, name: "parts.csv" },
    })

    const png = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-png" },
      options,
    )
    const answer = png.structuredContent as {
      result: { $result: string; type: string; size: number }
      text?: string
    }

    expect(answer.result).toMatchObject({ type: "image/png", size: 12 })
    expect(answer.text).toBeUndefined()

    const opened = await openResult(ctx, { tokenId, id: answer.result.$result })
    expect(opened?.bytes().subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    )
  })

  it("refuses a file it cannot keep, and reads a text one without a keeper", async () => {
    const server = await ready()

    const csv = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-csv" },
      PUBLIC,
    )
    expect(csv.structuredContent).toMatchObject({
      text: "part,count\ncog,42\n",
    })

    const png = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-png" },
      PUBLIC,
    )
    expect(png.isError).toBe(true)
    expect(textOf(png)).toMatch(/only as a kept result/)
  })

  it("sends, and files the email in Sent", async () => {
    const server = await ready()
    const result = await callServerTool(
      ctx,
      server,
      "send_email",
      {
        to: ["Charles Babbage <charles@example.com>"],
        subject: "Hello",
        text: "Thursday?",
      },
      PUBLIC,
    )

    expect(result.structuredContent).toMatchObject({
      sent: { savedTo: "Sent", subject: "Hello" },
    })
    expect(fake.sent).toHaveLength(1)
  })

  it("sends the text a handle stands for, and refuses an unknown one before anything is sent", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const kept = await keepResult(ctx, {
      tokenId,
      serverId: server.id,
      toolName: "get_attachment",
      text: "The whole report, kept.",
      mediaType: "text/plain",
    })
    const open = resultOpener(ctx, tokenId)

    await callServerTool(
      ctx,
      server,
      "send_email",
      {
        to: ["charles@example.com"],
        subject: "Report",
        text: { $result: kept.id },
      },
      { ...PUBLIC, open },
    )
    expect(fake.sent).toHaveLength(1)
    expect(fake.emails.at(-1)).toMatchObject({
      subject: "Report",
      text: "The whole report, kept.",
    })

    const before = fake.requests.length

    await expect(
      callServerTool(
        ctx,
        server,
        "send_email",
        { to: ["charles@example.com"], subject: "x", text: { $result: "no" } },
        { ...PUBLIC, open },
      ),
    ).rejects.toThrow(
      /A kept result named in the arguments is not there for this token/,
    )
    expect(fake.requests.length).toBe(before)
  })

  it("forwards an attachment it read, by its handle, under its own name or another", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const keepers = resultKeepers(ctx, tokenId)
    const options = {
      ...PUBLIC,
      keep: keepers.text,
      keepBytes: keepers.bytes,
      open: resultOpener(ctx, tokenId),
    }
    const read = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-png" },
      options,
    )
    const id = (read.structuredContent as { result: { $result: string } })
      .result.$result

    const sent = await callServerTool(
      ctx,
      server,
      "send_email",
      {
        to: ["charles@example.com"],
        subject: "The drawing",
        text: "As promised.",
        attachments: [{ $result: id }, { $result: id, name: "copy.png" }],
      },
      options,
    )

    expect(sent.isError).toBeUndefined()
    expect(fake.uploads).toHaveLength(2)
    expect(fake.uploads[0]!.content.subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    )
    expect(fake.emails.at(-1)!.attachments).toEqual([
      expect.objectContaining({ name: "drawing.png", type: "image/png" }),
      expect.objectContaining({ name: "copy.png", type: "image/png" }),
    ])
  })

  it("refuses attachments it cannot send, before anything is sent", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const open = resultOpener(ctx, tokenId)
    const kept = await keepBytes(ctx, {
      tokenId,
      serverId: server.id,
      toolName: "get_attachment",
      bytes: Buffer.alloc(8 * 1024 * 1024, 1),
      mediaType: "application/octet-stream",
      name: "big.bin",
    })
    const send = (attachments: unknown[], withOpen = true) =>
      callServerTool(
        ctx,
        server,
        "send_email",
        { to: ["charles@example.com"], subject: "s", text: "t", attachments },
        { ...PUBLIC, ...(withOpen ? { open } : {}) },
      )
    const before = fake.requests.length

    await expect(send([{ $result: "gone" }])).rejects.toThrow(
      /A kept result named in the arguments is not there for this token/,
    )
    await expect(
      send(Array.from({ length: 11 }, () => ({ $result: kept.id }))),
    ).resolves.toMatchObject(refused("invalid_arguments"))
    await expect(
      send([{ $result: kept.id }, { $result: kept.id }, { $result: kept.id }]),
    ).rejects.toThrow(/more than 20 MB/)
    await expect(
      send([{ $result: kept.id, name: "../evil" }]),
    ).resolves.toMatchObject(refused("invalid_arguments"))
    await expect(send([{ $result: kept.id }], false)).rejects.toThrow(
      /cannot read them/,
    )
    expect(fake.requests.length).toBe(before)
  })

  it("writes a draft in Drafts with an attachment by its handle, and sends nothing", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const keepers = resultKeepers(ctx, tokenId)
    const options = {
      ...PUBLIC,
      keep: keepers.text,
      keepBytes: keepers.bytes,
      open: resultOpener(ctx, tokenId),
    }
    const read = await callServerTool(
      ctx,
      server,
      "get_attachment",
      { id: "e1", attachment: "blob-png" },
      options,
    )
    const id = (read.structuredContent as { result: { $result: string } })
      .result.$result

    const result = await callServerTool(
      ctx,
      server,
      "create_draft",
      {
        to: ["Charles Babbage <charles@example.com>"],
        subject: "The drawing",
        text: "As promised.",
        in_reply_to: "e1",
        attachments: [{ $result: id, name: "engine.png" }],
      },
      options,
    )

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({
      draft: {
        mailboxId: "mb-drafts",
        mailbox: "Drafts",
        to: [{ name: "Charles Babbage", email: "charles@example.com" }],
      },
    })
    expect(fake.sent).toEqual([])
    const draftId = (result.structuredContent as { draft: { id: string } })
      .draft.id
    expect(fake.emails.find((email) => email.id === draftId)).toMatchObject({
      mailboxIds: { "mb-drafts": true },
      keywords: { $draft: true, $seen: true },
      attachments: [
        expect.objectContaining({ name: "engine.png", type: "image/png" }),
      ],
    })

    // A draft to nobody yet is a draft all the same.
    const bare = await callServerTool(
      ctx,
      server,
      "create_draft",
      { subject: "Notes", text: "" },
      options,
    )
    expect(bare.structuredContent).toMatchObject({
      draft: { to: [], mailboxId: "mb-drafts" },
    })
    expect(fake.sent).toEqual([])
  })

  it("refuses a draft's bad arguments and attachments before anything connects", async () => {
    const server = await ready()
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const open = resultOpener(ctx, tokenId)
    const draft = (args: Record<string, unknown>, withOpen = true) =>
      callServerTool(ctx, server, "create_draft", args, {
        ...PUBLIC,
        ...(withOpen ? { open } : {}),
      })
    const before = fake.requests.length

    await expect(
      draft({ to: ["a@b.c\r\nBcc: x@y.z"], subject: "", text: "" }),
    ).resolves.toMatchObject(refused("invalid_arguments"))
    await expect(
      draft({ subject: "", text: "", extra: true }),
    ).resolves.toMatchObject(refused("invalid_arguments"))
    await expect(
      draft({ subject: "s", text: "t", attachments: [{ $result: "gone" }] }),
    ).rejects.toThrow(
      /A kept result named in the arguments is not there for this token/,
    )
    await expect(
      draft(
        { subject: "s", text: "t", attachments: [{ $result: "gone" }] },
        false,
      ),
    ).rejects.toThrow(/create_draft's attachments .* cannot read them/)
    expect(fake.requests.length).toBe(before)
  })

  it("refuses bad arguments before anything is sent", async () => {
    const server = await ready()
    const before = fake.requests.length

    await expect(
      callServerTool(ctx, server, "get_email", { id: "e1", extra: 1 }, PUBLIC),
    ).resolves.toMatchObject(refused("invalid_arguments"))
    await expect(
      callServerTool(
        ctx,
        server,
        "send_email",
        { to: ["a@b.c\r\nBcc: x@y.z"], subject: "", text: "" },
        PUBLIC,
      ),
    ).resolves.toMatchObject(refused("invalid_arguments"))

    for (const args of [
      { to: [{ name: "Eve", email: "not an address" }] },
      { to: [{ name: "Eve\r\nBcc: x@y.z", email: "e@example.com" }] },
      { to: [{ email: "e@example.com", address: "x" }] },
      { to: ["a@example.com"], in_reply_to: "<e1>" },
      { to: ["a@example.com"], in_reply_to: "a b@example.com" },
    ]) {
      await expect(
        callServerTool(
          ctx,
          server,
          "send_email",
          { ...args, subject: "s", text: "t" },
          PUBLIC,
        ),
      ).resolves.toMatchObject(refused("invalid_arguments"))
    }

    expect(fake.requests.length).toBe(before)
  })

  it("sends to addresses as get_email gives them, in reply to a Message-ID", async () => {
    const server = await ready()
    const read = await callServerTool(
      ctx,
      server,
      "get_email",
      { id: "e1" },
      PUBLIC,
    )
    const email = read.structuredContent as {
      messageId: string
      from: Array<{ name: string | null; email: string }>
    }
    expect(email.messageId).toBe("engine-1@example.com")

    const result = await callServerTool(
      ctx,
      server,
      "send_email",
      {
        to: email.from,
        cc: ["Ada <ada@example.com>"],
        subject: "Re: The engine",
        text: "Thursday suits me.",
        in_reply_to: email.messageId,
      },
      PUBLIC,
    )

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({
      sent: {
        to: [{ name: "Charles Babbage", email: "charles@example.com" }],
        cc: [{ name: "Ada", email: "ada@example.com" }],
        answered: true,
      },
    })
    expect(fake.emails.at(-1)).toMatchObject({
      inReplyTo: ["engine-1@example.com"],
    })
    expect(fake.emails.find((e) => e.id === "e1")!.keywords).toMatchObject({
      $answered: true,
    })
  })

  it("refuses writing tools on a read-only account, whatever the catalogue says", async () => {
    const server = await ready({ readOnly: true })
    const before = fake.requests.length

    await expect(
      callServerTool(ctx, server, "delete_email", { id: "e1" }, PUBLIC),
    ).resolves.toMatchObject(refused("forbidden"))
    await expect(
      callServerTool(
        ctx,
        server,
        "create_draft",
        { subject: "s", text: "t" },
        PUBLIC,
      ),
    ).resolves.toMatchObject(refused("forbidden"))

    for (const [tool, args] of [
      ["create_mailbox", { name: "New" }],
      ["rename_mailbox", { mailbox: "Archive", name: "Old" }],
      ["delete_mailbox", { mailbox: "Archive" }],
      ["mark_email", { ids: ["e1"], add_keywords: ["x"] }],
      ["set_vacation_response", { enabled: true }],
    ] as const) {
      await expect(
        callServerTool(ctx, server, tool, args, PUBLIC),
      ).resolves.toMatchObject(refused("forbidden"))
    }

    expect(fake.requests.length).toBe(before)
    expect(fake.emails).toHaveLength(3)
    expect(fake.mailboxes).toHaveLength(5)
  })

  it("answers one email as it always has, and several with done and failed", async () => {
    const server = await ready()
    const one = await callServerTool(
      ctx,
      server,
      "move_email",
      { id: "e1", mailbox: "archive" },
      PUBLIC,
    )

    expect(one.structuredContent).toEqual({
      id: "e1",
      previousId: "e1",
      mailboxId: "mb-archive",
    })

    const several = await callServerTool(
      ctx,
      server,
      "mark_email",
      { ids: ["e1", "e2", "gone"], add_keywords: ["Paid"] },
      PUBLIC,
    )
    expect(several.isError).toBeUndefined()
    const answer = several.structuredContent as {
      done: Array<{ id: string; keywords: string[] }>
      failed: unknown[]
    }
    expect(answer.done.map((email) => [email.id, email.keywords])).toEqual([
      ["e1", ["paid"]],
      ["e2", ["paid"]],
    ])
    expect(answer.failed).toEqual([
      { id: "gone", error: "No email with that id." },
    ])

    const missing = await callServerTool(
      ctx,
      server,
      "delete_email",
      { id: "gone" },
      PUBLIC,
    )
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toMatch(/No email with that id/)
  })

  it("makes, moves and removes a mailbox, and sets the automatic reply", async () => {
    const server = await ready()
    const call = (tool: string, args: Record<string, unknown>) =>
      callServerTool(ctx, server, tool, args, PUBLIC)

    const made = await call("create_mailbox", { name: "Clients" })
    expect(made.structuredContent).toMatchObject({
      mailbox: { name: "Clients", path: "Clients" },
    })
    await call("create_mailbox", { name: "Acme", parent: "Clients" })
    expect(
      (await call("rename_mailbox", { mailbox: "Clients/Acme", parent: null }))
        .structuredContent,
    ).toMatchObject({ mailbox: { path: "Acme", parentId: null } })
    expect(
      (await call("delete_mailbox", { mailbox: "Acme" })).structuredContent,
    ).toMatchObject({ deleted: { name: "Acme" } })

    const refused = await call("delete_mailbox", { mailbox: "inbox" })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toMatch(/PCP does not delete it/)

    expect(
      (
        await call("set_vacation_response", {
          enabled: true,
          text: "Away",
        })
      ).structuredContent,
    ).toMatchObject({ vacationResponse: { enabled: true, text: "Away" } })
    expect(fake.vacation.isEnabled).toBe(true)
  })

  it("answers a request the server refuses as an error, and leaves the account's status alone", async () => {
    const server = await ready()
    const result = await callServerTool(
      ctx,
      server,
      "move_email",
      { id: "e1", mailbox: "Nowhere" },
      PUBLIC,
    )

    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/No mailbox called Nowhere/)
    expect((await getServer(ctx, server.id)).status).toBe("ok")
  })

  it("marks the account when its credentials stop working, or it cannot be reached", async () => {
    const server = await ready()
    fake = createFakeJmap({ authorize: () => false })

    await expect(
      callServerTool(ctx, server, "list_mailboxes", {}, PUBLIC),
    ).rejects.toMatchObject({ code: "unauthorized" })
    expect((await getServer(ctx, server.id)).status).toBe("auth_required")

    await api.close()
    await expect(
      callServerTool(ctx, server, "list_mailboxes", {}, PUBLIC),
    ).rejects.toMatchObject({ code: "upstream" })
    expect((await getServer(ctx, server.id)).status).toBe("error")
    api = await startTestApi()
  })

  it("is named in the gateway's instructions like any server", async () => {
    await ready()
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const scope = {
      ...(await resolveApiToken(token))!,
      publicUrl: PUBLIC.publicUrl,
    }
    const instructions = buildInstructions(await loadGatewayServers(scope))

    expect(instructions).toContain(
      "MCP servers, APIs, mail and calendar accounts",
    )
    expect(instructions).toContain("- mail: Mail (16 tools)")
  })
})

describe("OAuth", () => {
  it("needs connecting before anything reaches the server", async () => {
    const id = await account({
      authType: "oauth",
      authUsername: null,
      authSecretId: null,
    })
    const sync = await syncServerTools(ctx, await getServer(ctx, id), PUBLIC)

    expect(sync).toMatchObject({ status: "auth_required", toolCount: 0 })
    expect(sync.message).toMatch(/needs to be connected/)
    expect(fake.requests).toHaveLength(0)

    // The gateway answers with the connect panel instead.
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
      serverIds: [],
    })
    const result = await runCall(
      ctx,
      await getServer(ctx, id),
      "list_mailboxes",
      {},
      { ...PUBLIC, tokenId },
    )
    expect(result.structuredContent).toMatchObject({
      kind: "needs_owner",
      reason: "connect",
    })
  })
})

describe("an IMAP account's session", () => {
  afterEach(async () => {
    await closeMailSessions()
    clearMailDiagnostics()
  })

  function setup(connect?: () => Promise<ImapClientLike>) {
    const calls: string[] = []
    const make = (): ImapClientLike =>
      ({
        secureConnection: true,
        usable: true,
        capabilities: new Map([["IMAP4rev1", true]]),
        mailbox: { path: "INBOX", uidValidity: 7n, exists: 0 },
        async logout() {
          calls.push("logout")
        },
        close() {
          calls.push("close")
        },
        async noop() {},
        async list() {
          calls.push("list")
          return [
            {
              path: "INBOX",
              name: "INBOX",
              delimiter: "/",
              parentPath: "",
              flags: new Set<string>(),
            },
          ]
        },
        async getMailboxLock(path: string) {
          return { path, release() {} }
        },
        async fetchAll() {
          return []
        },
      }) as unknown as ImapClientLike
    const imap: ImapDeps = {
      connect: connect ?? (async () => make()),
      smtp: async () => {
        throw new Error("not used")
      },
      compose: async () => Buffer.from(""),
      sleep: async () => {},
    }

    return { imap, calls, make }
  }

  const credential = () => ({
    headers: {},
    login: { username: "ada@example.com", password: PASSWORD },
    redact: [PASSWORD],
  })

  async function imapAccount() {
    return account({
      protocol: "imap",
      url: "imaps://mail.example.com",
      smtpUrl: "smtps://mail.example.com",
    })
  }

  it("logs in once for the calls of an account, however they come", async () => {
    const id = await imapAccount()
    const row = await getServer(ctx, id)
    let logins = 0
    const { imap, calls, make } = setup(async () => {
      logins++
      return make()
    })

    await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        callMailTool(
          ctx,
          row,
          "search_emails",
          { limit: 1 },
          { credential: credential(), imap },
        ),
      ),
    )
    await callMailTool(
      ctx,
      row,
      "search_emails",
      { limit: 1 },
      { credential: credential(), imap },
    )

    expect(logins).toBeLessThanOrEqual(2)
    expect(calls).not.toContain("logout")
    // The names were listed by the connections that started together, not
    // by each of the six calls.
    expect(calls.filter((call) => call === "list").length).toBeLessThanOrEqual(
      2,
    )

    const kept = mailDiagnostics(id)
    expect(kept).toHaveLength(6)
    expect(kept[0]).toMatchObject({ tool: "search_emails", outcome: "ok" })
    expect(kept.some((call) => call.reused)).toBe(true)
  })

  it("closes the session when the account is deleted", async () => {
    const id = await imapAccount()
    const row = await getServer(ctx, id)
    const { imap, calls } = setup()

    await callMailTool(
      ctx,
      row,
      "search_emails",
      { limit: 1 },
      { credential: credential(), imap },
    )
    expect(mailSessionCount()).toBe(1)

    await deleteServer(ctx, id)
    expect(mailSessionCount()).toBe(0)
    expect(calls).toContain("logout")
  })

  it("is one session, whichever copy of the module calls", async () => {
    const id = await imapAccount()
    const row = await getServer(ctx, id)
    let logins = 0
    const { imap, calls, make } = setup(async () => {
      logins++
      return make()
    })
    const search = (call: typeof callMailTool) =>
      call(
        ctx,
        row,
        "search_emails",
        { limit: 1 },
        { credential: credential(), imap },
      )

    await search(callMailTool)
    // Another copy, as the Server Action that runs an approved call has.
    vi.resetModules()
    const other = await import("./accounts")
    expect(other.callMailTool).not.toBe(callMailTool)
    await search(other.callMailTool)
    await search(callMailTool)

    expect(logins).toBe(1)
    expect(calls).not.toContain("logout")
  })

  it("starts over when the account's login changes", async () => {
    const id = await imapAccount()
    const row = await getServer(ctx, id)
    let logins = 0
    const { imap, make } = setup(async () => {
      logins++
      return make()
    })
    const call = (password: string) =>
      callMailTool(
        ctx,
        row,
        "search_emails",
        { limit: 1 },
        {
          credential: {
            ...credential(),
            login: { username: "ada@example.com", password },
          },
          imap,
        },
      )

    await call(PASSWORD)
    await call(PASSWORD)
    expect(logins).toBe(1)
    await call("another-password-1234")
    expect(logins).toBe(2)
  })

  it("passes on a server's slow-down, and does not call the account broken", async () => {
    const id = await imapAccount()
    const row = await getServer(ctx, id)
    const { imap } = setup(async () => {
      throw Object.assign(new Error("Command failed"), {
        responseStatus: "NO",
        serverResponseCode: "THROTTLED",
        responseText: "Too many commands",
      })
    })
    const error = await callMailTool(
      ctx,
      row,
      "search_emails",
      { limit: 1 },
      { credential: credential(), imap },
    ).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(Error)
    expect(throttleOf(error)).toMatchObject({
      reason: expect.stringMatching(/throttl/i),
    })
    expect((await getServer(ctx, id)).status).not.toBe("error")
    expect(mailDiagnostics(id)[0]).toMatchObject({ outcome: "throttled" })
  })
})
