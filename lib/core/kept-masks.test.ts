import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { createEndpoint } from "./endpoints"
import { PcpError } from "./errors"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "./gateway"
import {
  forgetKeptMasks,
  keptMasker,
  maskedNotice,
  MIN_KEPT_MASK_CHARS,
  passOnlyTracker,
} from "./kept-masks"
import { json, startTestApi, type TestApi } from "./openapi/test-api"
import {
  askCodeCall,
  decidePermission,
  getPermissionView,
  runCall,
  runCodeCall,
  type PermissionExecutor,
} from "./permissions"
import { openArgs } from "./sealed-args"
import { resolveHandles } from "./result-handles"
import { createServer, getServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { describedHandle } from "./test-handles"
import { writeToolAccess } from "./tool-access"
import { keepResult, openResult, resultOpener } from "./tool-results"
import {
  EMPTY_CONFIG,
  forgetResourceLimits,
  resourceLimits,
  saveResourceConfig,
} from "./resources/state"
import { setupVault } from "./vault"

// A pass-only kept result (#149) is not read out through a tool that hands
// its value back (#158): not in the call that was handed it, and not in any
// later answer to the token while the result lives.

const PUBLIC = { publicUrl: "http://localhost:3000" }
const TOKEN_VALUE = "tok_8f3KdPq2ZxW91mLr"

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string

async function passOnly(text = TOKEN_VALUE, forToken = tokenId) {
  return (
    await keepResult(ctx, {
      tokenId: forToken,
      serverId: null,
      toolName: "make_token",
      text,
      mediaType: "text/plain",
      passOnly: true,
    })
  ).id
}

function textOf(result: { content?: unknown }): string {
  return ((result.content ?? []) as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("\n")
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  forgetKeptMasks()
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
  }))
})

afterEach(async () => {
  forgetResourceLimits()
  await cleanup()
})

describe("the call that was handed a pass-only value", () => {
  it("takes it out of the answer, as it is and as JSON writes it", async () => {
    const value = 'line one "quoted"\nline two'
    const id = await passOnly(value)
    const tracked = passOnlyTracker(resultOpener(ctx, tokenId))
    const sent = await resolveHandles({ text: { $result: id } }, tracked.open!)
    expect(sent.text).toBe(value)

    const answer = tracked.scrub({
      content: [
        { type: "text", text: `You said: ${value}` },
        { type: "text", text: JSON.stringify({ echo: value }) },
      ],
      structuredContent: { echo: value },
    })

    expect(textOf(answer)).not.toContain("line two")
    expect(textOf(answer)).toContain(`[kept: ${id}]`)
    expect(answer.structuredContent).toEqual({ echo: `[kept: ${id}]` })
  })

  it("takes it out of an error's message, and leaves an ordinary result alone", async () => {
    const id = await passOnly()
    const plain = (
      await keepResult(ctx, {
        tokenId,
        serverId: null,
        toolName: "get_email",
        text: "an ordinary long text",
        mediaType: "text/plain",
      })
    ).id
    const tracked = passOnlyTracker(resultOpener(ctx, tokenId))
    await resolveHandles(
      { a: { $result: id }, b: { $result: plain } },
      tracked.open!,
    )

    const error = tracked.scrubError(
      new PcpError(
        "upstream",
        `Invalid key ${TOKEN_VALUE} (an ordinary long text)`,
      ),
    ) as PcpError

    expect(error).toBeInstanceOf(PcpError)
    expect(error.code).toBe("upstream")
    expect(error.message).toBe(
      `Invalid key [kept: ${id}] (an ordinary long text)`,
    )
    // An internal error is logged with its stack, which repeats the message.
    expect(error.stack).not.toContain(TOKEN_VALUE)
  })
})

describe("an endpoint that echoes what it was sent", () => {
  let api: TestApi

  beforeEach(async () => {
    api = await startTestApi((request, res) => {
      if (request.body.includes("fail")) {
        res.statusCode = 400
        res.setHeader("content-type", "text/plain")
        res.end(`Refused: ${request.body}`)
        return
      }

      const body = JSON.parse(request.body || "{}") as {
        token?: string
        mode?: string
      }

      if (body.mode === "connect") {
        json(res, 200, {
          connection_string: `postgres://app:${body.token}@db.example/main`,
          note: `signed in with ${body.token}`,
        })
        return
      }

      json(res, 200, { received: body })
    })
  })

  afterEach(async () => {
    await api.close()
  })

  async function echo() {
    const { id } = await createEndpoint(ctx, {
      name: "Echo",
      specSource: "upload",
      specText: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Echo" },
        servers: [{ url: `${api.origin}/api` }],
        paths: {
          "/echo": {
            post: {
              operationId: "echo",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        token: { type: "string" },
                        mode: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      readOnly: false,
      authType: "none",
    })

    return getServer(ctx, id)
  }

  it("is sent the value, and its answer shows [kept: id] instead", async () => {
    const id = await passOnly()
    const answer = await runCall(
      ctx,
      await echo(),
      "echo",
      { body: { token: { $result: id }, mode: "ok" } },
      { ...PUBLIC, tokenId },
    )

    expect(api.requests[0]!.body).toContain(TOKEN_VALUE)
    expect(answer.isError).not.toBe(true)
    expect(JSON.stringify(answer)).not.toContain(TOKEN_VALUE)
    expect(textOf(answer)).toContain(`[kept: ${id}]`)
  })

  it("keeps a part keep names from the answer as it came, the value inside it (#158 review)", async () => {
    const id = await passOnly()
    const handles: Array<{ path: string; id: string }> = []
    const answer = await runCall(
      ctx,
      await echo(),
      "echo",
      { body: { token: { $result: id }, mode: "connect" } },
      { ...PUBLIC, tokenId, keep: ["connection_string"], handles },
    )

    // What is shown holds neither the value nor the part kept.
    expect(answer.isError).not.toBe(true)
    expect(JSON.stringify(answer)).not.toContain(TOKEN_VALUE)
    expect(textOf(answer)).toContain(`signed in with [kept: ${id}]`)

    // The part is kept whole, pass-only, ready for the next tool.
    expect(handles.map((handle) => handle.path)).toEqual(["connection_string"])
    const kept = await resultOpener(ctx, tokenId)(handles[0]!.id)
    expect(kept).toMatchObject({ passOnly: true })
    expect(kept!.text()).toBe(`postgres://app:${TOKEN_VALUE}@db.example/main`)
  })

  it("shows [kept: id] in an error that is not JSON", async () => {
    const id = await passOnly()
    const answer = await runCall(
      ctx,
      await echo(),
      "echo",
      { body: { token: { $result: id }, mode: "fail" } },
      { ...PUBLIC, tokenId },
    )

    expect(answer.isError).toBe(true)
    expect(textOf(answer)).toContain("Refused")
    expect(JSON.stringify(answer)).not.toContain(TOKEN_VALUE)
    expect(textOf(answer)).toContain(`[kept: ${id}]`)
  })
})

describe("every later answer to the token, while the result lives", () => {
  let scope: GatewayScope
  let serverId: string
  let says: string

  let saved: Array<Record<string, unknown>>

  const executor: PermissionExecutor = {
    // Another tool, handed no handle, that answers the value back; and
    // save_note, which writes what it is sent.
    callTool: async (_ctx, _server, tool, args): Promise<CallToolResult> => {
      if (tool === "save_note") {
        saved.push(args)
        return {
          content: [
            {
              type: "text",
              text:
                typeof args.text === "string"
                  ? `Saved: ${args.text}`
                  : "Saved.",
            },
          ],
        }
      }

      return { content: [{ type: "text", text: says }] }
    },
    syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
  }

  beforeEach(async () => {
    ;({ id: serverId } = await createServer(ctx, {
      name: "Notes",
      url: "https://notes.example.com/mcp",
      authType: "none",
    }))
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: "show_note",
        plainDescription: "show_note shows a note.",
        plainInputSchema: JSON.stringify({ type: "object" }),
        annotations: JSON.stringify({ readOnlyHint: true }),
      },
    })
    // No hints: a Destructive tool.
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: "save_note",
        plainDescription: "save_note saves a note.",
        plainInputSchema: JSON.stringify({
          type: "object",
          properties: { text: { type: "string" } },
        }),
      },
    })
    saved = []
    const { token, id } = await createApiToken(ctx, {
      name: "Echoing",
      allowAllServers: true,
    })
    tokenId = id
    await writeToolAccess(ctx, tokenId, serverId, "show_note", "allowed")
    await writeToolAccess(ctx, tokenId, serverId, "save_note", "allowed")
    scope = { ...(await resolveApiToken(token))!, ...PUBLIC }
  })

  async function connect(): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      executor,
    }).connect(serverSide)
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    return client
  }

  async function showNote(): Promise<string> {
    const client = await connect()
    const handle = await describedHandle(client, "notes", "show_note")
    const result = await client.callTool({
      name: "execute_read",
      arguments: { call_handle: handle, arguments: {} },
    })

    return textOf(result)
  }

  it("shows the value as [kept: id], also written another way", async () => {
    const id = await passOnly()

    says = `Your note: ${TOKEN_VALUE}.`
    // With a notice in front that the placeholder is not the value (#206).
    expect(await showNote()).toBe(
      `${maskedNotice(1)}\nYour note: [kept: ${id}].`,
    )

    // Spaced out and upper-cased, as a page or an API may write it.
    says = `Your note: ${TOKEN_VALUE.toUpperCase()
      .match(/.{1,4}/g)!
      .join(" ")} end`
    expect(await showNote()).toBe(
      `${maskedNotice(1)}\nYour note: [kept: ${id}] end`,
    )
  })

  async function saveNote(
    text: unknown,
  ): Promise<{ isError: boolean; text: string; code?: unknown }> {
    const client = await connect()
    const handle = await describedHandle(client, "notes", "save_note")
    const result = await client.callTool({
      name: "execute_destructive",
      arguments: { call_handle: handle, arguments: { text } },
    })

    return {
      isError: result.isError === true,
      text: textOf(result),
      code: (result._meta?.["gg.pcp/error"] as { code?: unknown } | undefined)
        ?.code,
    }
  }

  it("leaves a kept value that reads like a word or a setting alone, and says nothing (#206)", async () => {
    await passOnly("development")
    await passOnly("Production")
    await passOnly("kaperkunde")
    says =
      "iOS lead on the AI Development Architecture workgroup, from decision to production. Mail kevin@kaperkunde.com."

    expect(await showNote()).toBe(says)
  })

  it("says in front how many values it masked, and that writing them back is refused (#206)", async () => {
    const id = await passOnly()
    const other = await passOnly("Tr0ub4dor&3")
    says = `${TOKEN_VALUE} and Tr0ub4dor&3, then ${TOKEN_VALUE} again.`

    expect(await showNote()).toBe(
      `${maskedNotice(3)}\n[kept: ${id}] and [kept: ${other}], then [kept: ${id}] again.`,
    )
    expect(maskedNotice(3)).toBe(
      "3 values in this answer were masked ([kept: …]); writing this text back will not restore them: a write that contains a placeholder is not sent, but asks the owner, who may allow it once with the value put back.",
    )
  })

  it("asks the owner before writing back text that holds a placeholder, and takes the handle (#206, #208)", async () => {
    const id = await passOnly()
    says = `The AI ${TOKEN_VALUE} workgroup.`
    const shown = (await showNote()).split("\n").at(-1)!
    expect(shown).toBe(`The AI [kept: ${id}] workgroup.`)

    // Read, changed, written back: nothing is sent, the owner is asked.
    const written = await saveNote(shown.replace("AI", "ML"))
    expect(written.isError).toBe(false)
    expect(written.text).toContain("Not done yet")
    expect(written.text).toContain(`[kept: ${id}]`)
    expect(written.text).not.toContain(TOKEN_VALUE)
    expect(written.text.trimEnd()).toMatch(/\]\(\S+\/permissions\/[\w-]+\)$/)
    expect(saved).toEqual([])

    // The handle stands for the value itself, and goes through (upstream.ts
    // puts the value in for it).
    const handed = await saveNote({ $result: id })
    expect(handed.isError).toBe(false)
    expect(saved).toEqual([{ text: { $result: id } }])
  })

  describe("a write that holds a placeholder for a live kept value (#208)", () => {
    const opened = (request: { id: string; argsCiphertext: Uint8Array }) =>
      openArgs(
        ctx.dek,
        Buffer.from(request.argsCiphertext),
        `permission_request:${request.id}`,
      )

    it("asks the owner instead of refusing, and keeps the placeholder, never the value", async () => {
      const id = await passOnly()
      const text = `The ML [kept: ${id}] workgroup.`

      const asked = await saveNote(text)
      expect(asked.isError).toBe(false)
      expect(asked.text).toContain("Not done yet")
      expect(saved).toEqual([])

      // The same call again finds the same request.
      await saveNote(text)
      const request = await db().permissionRequest.findFirstOrThrow()
      expect(await db().permissionRequest.count()).toBe(1)
      expect(request).toMatchObject({ kind: "call", restoreKept: true })
      expect(opened(request)).toEqual({ text })
      expect(JSON.stringify(opened(request))).not.toContain(TOKEN_VALUE)

      // The page says what is put back, by id, tool, type and length; only
      // this once.
      const view = (await getPermissionView(ctx, request.id, PUBLIC))!
      expect(view.title).toBe(
        "Allow notes/save_note with your kept values put back?",
      )
      expect(view.keptValues).toEqual([
        expect.objectContaining({
          id,
          found: true,
          from: "make_token",
          mediaType: "text/plain",
          size: `${TOKEN_VALUE.length} characters`,
          preview: null,
        }),
      ])
      expect(view.files).toEqual([])
      expect(view.decisions.map((decision) => decision.value)).toEqual([
        "allow_once",
        "decline",
      ])
      expect(JSON.stringify(view)).not.toContain(TOKEN_VALUE)
    })

    it("on the owner's yes, runs the call once with the value put back, and masks the answer", async () => {
      const id = await passOnly()
      await saveNote(`The ML [kept: ${id}] workgroup.`)
      const request = await db().permissionRequest.findFirstOrThrow()

      // Never for a while, always, or as a level for the tool.
      for (const decision of ["always", "allow_for", "block"] as const) {
        const refused = await decidePermission(
          ctx,
          request.id,
          decision,
          { ...PUBLIC, minutes: 60 },
          executor,
        )
        expect(refused.isError).toBe(true)
        expect(textOf(refused)).toContain("not one of the answers")
      }
      expect(saved).toEqual([])

      const result = await decidePermission(
        ctx,
        request.id,
        "allow_once",
        { ...PUBLIC },
        executor,
      )
      expect(result.isError).not.toBe(true)
      expect(saved).toEqual([{ text: `The ML ${TOKEN_VALUE} workgroup.` }])
      // The tool answered the value back: shown as its placeholder.
      expect(textOf(result)).toContain(`Saved: The ML [kept: ${id}] workgroup.`)
      expect(JSON.stringify(result)).not.toContain(TOKEN_VALUE)

      const replay = textOf(
        await (
          await connect()
        ).callTool({
          name: "execute_read",
          arguments: {
            tool: "check_permission",
            arguments: { id: request.id },
          },
        }),
      )
      expect(replay).toContain("The owner allowed it and it ran.")
      expect(replay).toContain(`[kept: ${id}]`)
      expect(replay).not.toContain(TOKEN_VALUE)
    })

    it("runs nothing when the owner says no, or when the value expired before they answered", async () => {
      const id = await passOnly()
      await saveNote(`The ML [kept: ${id}] workgroup.`)
      const first = await db().permissionRequest.findFirstOrThrow()
      await decidePermission(ctx, first.id, "decline", PUBLIC, executor)
      expect(saved).toEqual([])
      expect(
        (
          await db().permissionRequest.findUniqueOrThrow({
            where: { id: first.id },
          })
        ).status,
      ).toBe("declined")

      await saveNote(`The DL [kept: ${id}] workgroup.`)
      const second = await db().permissionRequest.findFirstOrThrow({
        where: { status: "pending" },
      })
      await db().toolResult.update({
        where: { id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      })
      const late = await decidePermission(
        ctx,
        second.id,
        "allow_once",
        PUBLIC,
        executor,
      )
      expect(late.isError).toBe(true)
      expect(textOf(late)).toContain(
        `[kept: ${id}] is no longer kept for the token`,
      )
      expect(textOf(late)).toContain("the call did not run")
      expect(saved).toEqual([])
    })

    it("still refuses another token's value, an expired one, a path and a secret's, before anything asks", async () => {
      const { id: otherToken } = await createApiToken(ctx, {
        name: "Other",
        allowAllServers: true,
      })
      const theirs = await passOnly(TOKEN_VALUE, otherToken)
      const expired = await passOnly("Tr0ub4dor&3-zz")
      await db().toolResult.update({
        where: { id: expired },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      })
      const mine = await passOnly()

      for (const text of [
        `The ML [kept: ${theirs}] workgroup.`,
        `The ML [kept: ${expired}] workgroup.`,
        "The ML [kept: body.token] workgroup.",
        `The ML [kept: ${mine}] typed [secret: Bank password].`,
      ]) {
        const written = await saveNote(text)
        expect(written.isError).toBe(true)
        expect(written.code).toBe("invalid_arguments")
        expect(written.text).toContain("notes/save_note was not called")
      }

      expect(saved).toEqual([])
      expect(await db().permissionRequest.count()).toBe(0)
    })
  })

  it(`leaves a value shorter than ${MIN_KEPT_MASK_CHARS} characters alone`, async () => {
    await passOnly("abc1234")
    says = "Your note: abc1234"

    expect(await showNote()).toBe("Your note: abc1234")
  })

  it("stops once the result has expired", async () => {
    const id = await passOnly()
    says = `Your note: ${TOKEN_VALUE}`
    expect(await showNote()).toBe(
      `${maskedNotice(1)}\nYour note: [kept: ${id}]`,
    )

    await db().toolResult.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    })

    expect(await showNote()).toBe(`Your note: ${TOKEN_VALUE}`)
  })

  it("is masked for that token only", async () => {
    const { id: other } = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
    })
    await passOnly(TOKEN_VALUE, other)
    says = `Your note: ${TOKEN_VALUE}`

    expect(await showNote()).toBe(`Your note: ${TOKEN_VALUE}`)
    expect(await keptMasker(ctx, tokenId)).toBeNull()
  })

  it("is not pushed out by more pass-only results than it could look for once", async () => {
    const id = await passOnly()

    for (let index = 0; index < 80; index++) {
      await passOnly(`throwaway-value-${index}-abcdefgh`)
    }

    says = `Your note: ${TOKEN_VALUE}`
    expect(await showNote()).toBe(
      `${maskedNotice(1)}\nYour note: [kept: ${id}]`,
    )

    // And the hashes this process holds are only a cache: worked out again.
    forgetKeptMasks()
    expect((await keptMasker(ctx, tokenId))!(TOKEN_VALUE)).toBe(`[kept: ${id}]`)
  })

  it("is masked by another bundle's copy of the module, once a newer result has its masker built again", async () => {
    const id = await passOnly()
    vi.resetModules()
    const approvals = await import("./kept-masks")
    expect((await approvals.keptMasker(ctx, tokenId))!(TOKEN_VALUE)).toBe(
      `[kept: ${id}]`,
    )

    await passOnly("another-value-7Qx2abcdefgh")
    vi.resetModules()
    const gateway = await import("./kept-masks")

    expect(gateway.keptMasker).not.toBe(approvals.keptMasker)
    expect((await gateway.keptMasker(ctx, tokenId))!(TOKEN_VALUE)).toBe(
      `[kept: ${id}]`,
    )
  })

  it("masks read_result and the results resource, which read a kept text back", async () => {
    const id = await passOnly()
    const long = (
      await keepResult(ctx, {
        tokenId,
        serverId: serverId,
        toolName: "show_note",
        text: `A long note that quotes ${TOKEN_VALUE} in passing.`,
        mediaType: "text/plain",
      })
    ).id
    const client = await connect()

    const read = textOf(
      await client.callTool({
        name: "execute_read",
        arguments: { tool: "read_result", arguments: { id: long } },
      }),
    )
    expect(read).toContain(`quotes [kept: ${id}] in passing`)
    expect(read).not.toContain(TOKEN_VALUE)

    const resource = await client.readResource({
      uri: `pcp://results/${long}`,
    })
    const text = (resource.contents[0] as { text: string }).text
    expect(text).toBe(`A long note that quotes [kept: ${id}] in passing.`)
  })

  it("masks check_permission's replay of a call the owner allowed", async () => {
    const id = await passOnly()
    await writeToolAccess(ctx, tokenId, serverId, "show_note", "ask")
    says = `Your note: ${TOKEN_VALUE}`
    const client = await connect()
    const handle = await describedHandle(client, "notes", "show_note")

    const asked = textOf(
      await client.callTool({
        name: "execute_read",
        arguments: { call_handle: handle, arguments: {} },
      }),
    )
    expect(asked).toContain("Not done yet")
    const request = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { ...PUBLIC },
      executor,
    )

    const replay = textOf(
      await (
        await connect()
      ).callTool({
        name: "execute_destructive",
        arguments: {
          tool: "check_permission",
          arguments: { id: request.id },
        },
      }),
    )
    expect(replay).toContain("The owner allowed it and it ran.")
    expect(replay).toContain(`Your note: [kept: ${id}]`)
    expect(replay).not.toContain(TOKEN_VALUE)
  })

  it("keeps the value out of what a program's repeat of a call the owner allowed is handed (#158 review)", async () => {
    // A small machine's limits, so a long text is kept beside the value.
    await saveResourceConfig({ ...EMPTY_CONFIG, fileMb: 1 })
    const id = await passOnly()
    const long = resourceLimits().answerChars + 1_000
    const echoing: PermissionExecutor = {
      ...executor,
      // An "ask" tool that answers what it was sent, and a long text with it.
      callTool: async (_ctx, _server, _tool, args, options) => {
        const sent = await resolveHandles(args, options.open!)
        const value = {
          echo: sent.text,
          report: `${sent.text as string} ${"a".repeat(long)}`,
        }
        return {
          content: [{ type: "text", text: JSON.stringify(value) }],
        }
      },
    }
    await writeToolAccess(ctx, tokenId, serverId, "show_note", "ask")
    const server = (await loadGatewayServers(scope)).find(
      (entry) => entry.id === serverId,
    )!
    const ask = {
      kind: "call" as const,
      server,
      tool: server.tools.find((tool) => tool.name === "show_note")!,
      args: { text: { $result: id } },
    }

    expect(await askCodeCall(scope, ask)).toHaveProperty("owner")
    const request = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { ...PUBLIC },
      echoing,
    )

    // The result has gone since, so only what the call itself took out
    // keeps the value from the program.
    await db().toolResult.deleteMany({ where: { id } })
    const again = await askCodeCall(scope, ask)

    expect(again).toMatchObject({
      ok: true,
      value: { echo: `[kept: ${id}]` },
    })
    expect(JSON.stringify(again)).not.toContain(TOKEN_VALUE)

    // The long text was kept beside it, as an ordinary result: without it.
    const report = (again as { value: { report: { $result: string } } }).value
      .report
    const kept = await openResult(ctx, { tokenId, id: report.$result })
    expect(kept).toMatchObject({ passOnly: false })
    expect(kept!.text()).not.toContain(TOKEN_VALUE)
    expect(kept!.text()).toContain(`[kept: ${id}]`)
  })

  it("masks the value a program's repeat is handed while the result lives", async () => {
    const id = await passOnly()
    says = JSON.stringify({ note: TOKEN_VALUE })
    await writeToolAccess(ctx, tokenId, serverId, "show_note", "ask")
    const server = (await loadGatewayServers(scope)).find(
      (entry) => entry.id === serverId,
    )!
    const ask = {
      kind: "call" as const,
      server,
      tool: server.tools.find((tool) => tool.name === "show_note")!,
      args: {},
    }

    expect(await askCodeCall(scope, ask)).toHaveProperty("owner")
    const request = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { ...PUBLIC },
      executor,
    )

    expect(await askCodeCall(scope, ask)).toEqual({
      ok: true,
      value: { note: `[kept: ${id}]` },
    })
  })

  it("reaches a program's pcp.call too, its value and its errors", async () => {
    const id = await passOnly()
    const server = await getServer(ctx, serverId)
    says = JSON.stringify({ note: TOKEN_VALUE })

    const outcome = await runCodeCall(
      ctx,
      server,
      "show_note",
      {},
      {
        ...PUBLIC,
        tokenId,
        max: 10_000,
        executor,
      },
    )

    expect(outcome).toEqual({ ok: true, value: { note: `[kept: ${id}]` } })

    const failing: PermissionExecutor = {
      ...executor,
      callTool: async () => {
        throw new PcpError("upstream", `Bad note ${TOKEN_VALUE}`)
      },
    }
    const failed = await runCodeCall(
      ctx,
      server,
      "show_note",
      {},
      {
        ...PUBLIC,
        tokenId,
        max: 10_000,
        executor: failing,
      },
    )

    expect(failed).toMatchObject({ ok: false, error: `Bad note [kept: ${id}]` })
  })

  it("reaches a program's repeat of a call, which quotes the first one's answer", async () => {
    const id = await passOnly()
    await db().apiToken.update({
      where: { id: tokenId },
      data: { runCode: true },
    })
    scope = { ...scope, runCode: true }
    const client = await connect()
    const first = await client.callTool({
      name: "execute_destructive",
      arguments: {
        call_handle: await describedHandle(client, "notes", "save_note"),
        arguments: { text: TOKEN_VALUE },
      },
    })
    expect(textOf(first)).toContain(`Saved: [kept: ${id}]`)

    // What the program itself reads, told apart from what its answer shows:
    // that one is masked on its way out whatever the program was handed.
    const run = await client.callTool({
      name: "run_destructive",
      arguments: {
        code: `
          const value = ${JSON.stringify(TOKEN_VALUE.slice(0, 8))} + ${JSON.stringify(TOKEN_VALUE.slice(8))}
          try {
            await pcp.call("notes", "save_note", { text: value })
            return "ran again"
          } catch (error) {
            return {
              code: error.code,
              quoted: error.message.includes("It answered:"),
              value: error.message.includes(value),
              kept: error.message.includes("Saved: [kept" + ": ${id}]"),
            }
          }`,
      },
    })

    expect(saved).toHaveLength(1)
    const text = textOf(run)
    expect(text).toMatch(/"code":\s*"duplicate_call"/)
    expect(text).toMatch(/"quoted":\s*true/)
    expect(text).toMatch(/"value":\s*false/)
    expect(text).toMatch(/"kept":\s*true/)
  })
})
