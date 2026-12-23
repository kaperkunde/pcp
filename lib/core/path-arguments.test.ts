import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "./gateway"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { describedHandle } from "./test-handles"
import { writeToolAccess } from "./tool-access"
import { keepBytes, keepResult } from "./tool-results"
import { setupVault } from "./vault"

// A kept file's handle in an MCP server's path argument would arrive as the
// file's base64: refused before it is sent or the owner asked, with the way
// to put the file where the server reads it.

const PUBLIC = { publicUrl: "http://localhost:3000" }

let cleanup: () => Promise<void>
let ctx: VaultContext
let scope: GatewayScope
let serverId: string
let sent: Array<Record<string, unknown>>
let photo: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: serverId } = await createServer(ctx, {
    name: "Chat",
    url: "https://chat.example.com/mcp",
    authType: "none",
  }))
  await db().mcpTool.create({
    data: {
      id: randomUUID(),
      serverId,
      plainName: "send_file",
      plainDescription: "Sends a file.",
      plainInputSchema: JSON.stringify({
        type: "object",
        properties: {
          media_path: { type: "string", description: "Absolute path." },
          filePaths: { type: "array", items: { type: "string" } },
          image_path: { type: "string", description: "A path or base64." },
          media: { type: "string" },
        },
      }),
    },
  })
  const { token, id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  scope = { ...(await resolveApiToken(token))!, ...PUBLIC }
  photo = (
    await keepBytes(ctx, {
      tokenId,
      serverId: null,
      toolName: "create_upload_link",
      bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
      mediaType: "image/jpeg",
      name: "photo.jpg",
    })
  ).id
  sent = []
})

afterEach(() => cleanup())

async function sendFile(args: Record<string, unknown>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope), {
    executor: {
      callTool: async (_ctx, _server, _tool, given) => {
        sent.push(given)
        return { content: [{ type: "text", text: "Sent." }] }
      },
      syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
    },
  }).connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  const result = await client.callTool({
    name: "execute_destructive",
    arguments: {
      call_handle: await describedHandle(client, "chat", "send_file"),
      arguments: args,
    },
  })

  return {
    isError: result.isError === true,
    text: (result.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("\n"),
  }
}

describe("a kept file's handle where a tool wants a path", () => {
  it("is refused before the owner is asked, saying how the file gets there", async () => {
    for (const args of [
      { media_path: { $result: photo } },
      { filePaths: [{ $result: photo }] },
    ]) {
      const refused = await sendFile(args)

      expect(refused.isError).toBe(true)
      expect(refused.text).toContain(
        `"${Object.keys(args)[0]}" takes a path, and a kept file's handle`,
      )
      expect(refused.text).toContain("put_file")
      expect(refused.text).toContain("save_file")
    }

    expect(sent).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("passes a path, a kept text, a form chosen with as, and arguments that take content", async () => {
    await writeToolAccess(ctx, scope.tokenId, serverId, "send_file", "allowed")
    const path = (
      await keepResult(ctx, {
        tokenId: scope.tokenId,
        serverId: null,
        toolName: "put_file",
        text: "/media/photo.jpg",
        mediaType: "text/plain",
      })
    ).id
    const calls = [
      { media_path: "/media/photo.jpg" },
      { media_path: { $result: path } },
      { media_path: { $result: photo, as: "base64" } },
      { image_path: { $result: photo } },
      { media: { $result: photo } },
    ]

    for (const args of calls) {
      expect(await sendFile(args)).toMatchObject({ isError: false })
    }

    expect(sent).toEqual(calls)
  })
})
