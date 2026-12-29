import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import {
  clientFileUrl,
  importClientFile,
  MAX_CLIENT_FILE_REDIRECTS,
} from "./client-files"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer } from "./gateway"
import { AddressBlockedError } from "./openapi/address"
import { send } from "./openapi/transport"
import { readRequestLog } from "./request-log"
import {
  EMPTY_CONFIG,
  forgetResourceLimits,
  saveResourceConfig,
} from "./resources/state"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { openResult } from "./tool-results"
import { setupVault } from "./vault"

// A file attached in ChatGPT, imported by the reference ChatGPT fills in:
// where PCP downloads from, what it refuses, and what the token gets.

vi.mock("./openapi/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openapi/transport")>()),
  send: vi.fn(),
}))

const sent = vi.mocked(send)
const PUBLIC_URL = "https://pcp.example"
const PDF = Buffer.from("%PDF-1.4\n% statement\n")
const URL_ = "https://files.oaiusercontent.com/file-abc?sig=TOPSECRET"

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string
let closing: Array<() => Promise<void>>

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  forgetResourceLimits()
  sent.mockReset()
  closing = []
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  for (const close of closing) await close()
  await cleanup()
  forgetResourceLimits()
})

async function connect(shareFiles = true): Promise<Client> {
  const made = await createApiToken(ctx, {
    name: "ChatGPT",
    allowAllServers: true,
    shareFiles,
  })
  tokenId = made.id
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    { ...(await resolveApiToken(made.token))!, publicUrl: PUBLIC_URL },
    [],
  ).connect(serverSide)
  const client = new Client({ name: "openai-mcp", version: "1.0.0" })
  await client.connect(clientSide)
  closing.push(() => client.close())
  return client
}

const file = (more: Record<string, unknown> = {}) => ({
  download_url: URL_,
  file_id: "file-abc",
  ...more,
})

function pdf(headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(PDF), { headers })
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

async function imported(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool({ name: "import_file", arguments: args })
  return {
    isError: result.isError === true,
    text: JSON.stringify(result),
    value: result.structuredContent as {
      result: { $result: string }
      name: string | null
      type: string
      size: number
    },
  }
}

describe("import_file", () => {
  it("is listed with the shape ChatGPT fills an attachment into, only for a token that moves files", async () => {
    const { tools } = await (await connect()).listTools()
    const tool = tools.find((each) => each.name === "import_file")!

    expect(tool._meta).toEqual({ "openai/fileParams": ["file"] })
    expect(tool.inputSchema.required).toEqual(["file"])
    const schema = tool.inputSchema.properties!.file as {
      type: string
      properties: Record<string, { type: string }>
      required: string[]
    }
    expect(schema.type).toBe("object")
    expect(Object.keys(schema.properties).sort()).toEqual([
      "download_url",
      "file_id",
      "file_name",
      "mime_type",
    ])
    expect(schema.required.sort()).toEqual(["download_url", "file_id"])

    const without = await (await connect(false)).listTools()
    expect(without.tools.map((each) => each.name)).not.toContain("import_file")
  })

  it("keeps the attachment as a handle another tool takes, and says nothing of its address or content", async () => {
    const client = await connect()
    sent.mockResolvedValueOnce(pdf({ "content-type": "application/pdf" }))

    const answer = await imported(client, {
      file: file({ file_name: "../statement.pdf" }),
    })
    expect(answer.isError).toBe(false)
    expect(answer.value).toMatchObject({
      name: "statement.pdf",
      type: "application/pdf",
      size: PDF.length,
    })
    for (const hidden of ["TOPSECRET", "oaiusercontent", "%PDF", "file-abc"]) {
      expect(answer.text).not.toContain(hidden)
    }

    // Only public addresses, and never PCP's own.
    const options = sent.mock.calls[0]![2]!
    expect(options.publicOnly).toBe(true)
    expect(options.addressCheck!("192.168.1.10", 443)).toBe(false)
    expect(options.addressCheck!("127.0.0.1", 443)).toBe(false)
    expect(options.addressCheck!("8.8.8.8", 443)).toBe(true)

    const id = answer.value.result.$result
    const opened = await openResult(ctx, { tokenId, id })
    expect(opened!.bytes().equals(PDF)).toBe(true)
    expect(opened!.passOnly).toBe(false)

    // By handle, to another tool; not to another token.
    const shared = await client.callTool(entryCall("share_result", { id }))
    expect(shared.isError).toBeFalsy()
    expect(JSON.stringify(shared.content)).toContain(`size\\": ${PDF.length}`)
    const other = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
    })
    expect(await openResult(ctx, { tokenId: other.id, id })).toBeNull()

    await vi.waitFor(async () => {
      const { entries } = await readRequestLog(ctx)
      const lines = entries.filter((entry) => entry.tool === "import_file")
      expect(lines).toHaveLength(1)
      expect(JSON.stringify(lines)).not.toMatch(/TOPSECRET|statement/)
    })
  })

  it("asks for the attachment again, or the upload link, when ChatGPT did not fill it in", async () => {
    const client = await connect()

    for (const args of [
      {},
      { file: "file-abc" },
      { file: { file_id: "file-abc" } },
    ]) {
      const answer = await imported(client, args)
      expect(answer.isError, JSON.stringify(args)).toBe(true)
      expect(answer.text).toContain("create_upload_link")
    }
    // A kept result's handle is no address.
    expect(
      await imported(client, {
        file: file({ download_url: { $result: "abc" } }),
      }),
    ).toMatchObject({ isError: true })
    expect(sent).not.toHaveBeenCalled()
  })

  it("is called directly, not through execute", async () => {
    const result = await (
      await connect()
    ).callTool({
      name: "execute_write",
      arguments: { tool: "import_file", arguments: { file: file() } },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).toContain("call it directly")
    expect(sent).not.toHaveBeenCalled()
  })
})

describe("where an attachment is downloaded from", () => {
  const take = (download_url = URL_, more: Record<string, unknown> = {}) =>
    importClientFile(ctx, {
      tokenId,
      file: { ...file(more), download_url },
    })

  beforeEach(async () => {
    await connect()
  })

  it("is ChatGPT's file host over https alone", async () => {
    expect(clientFileUrl(URL_)).not.toBeNull()

    for (const address of [
      "http://files.oaiusercontent.com/a",
      "https://files.oaiusercontent.com:8443/a",
      "https://user:pw@files.oaiusercontent.com/a",
      "https://files.oaiusercontent.com.evil.example/a",
      "https://eviloaiusercontent.com/a",
      "https://evil.example/files.oaiusercontent.com",
      "https://files.oaiusercontent.com@evil.example/a",
      "https://127.0.0.1/a",
      "https://169.254.169.254/latest/meta-data",
      "file:///etc/passwd",
      "file-abc",
      "",
    ]) {
      await expect(take(address), address).rejects.toMatchObject({
        code: "validation",
      })
    }
    expect(sent).not.toHaveBeenCalled()
  })

  it("follows a redirect within that host's domain only, and not for ever", async () => {
    sent
      .mockResolvedValueOnce(redirect("https://cdn.oaiusercontent.com/b"))
      .mockResolvedValueOnce(redirect("/c"))
      .mockResolvedValueOnce(pdf())
    expect((await take()).length).toBe(PDF.length)
    expect(sent.mock.calls.map(([url]) => url)).toEqual([
      URL_,
      "https://cdn.oaiusercontent.com/b",
      "https://cdn.oaiusercontent.com/c",
    ])

    for (const location of [
      "https://evil.example/TOPSECRET",
      "http://files.oaiusercontent.com/a",
      "http://169.254.169.254/",
    ]) {
      sent.mockReset().mockResolvedValueOnce(redirect(location))
      const error = await take().catch((thrown: Error) => thrown)
      expect(error).toMatchObject({ code: "upstream" })
      expect((error as Error).message).not.toContain("TOPSECRET")
      expect(sent).toHaveBeenCalledTimes(1)
    }

    sent.mockReset().mockImplementation(async () => redirect("/again"))
    await expect(take()).rejects.toThrow(/too many times/)
    expect(sent).toHaveBeenCalledTimes(MAX_CLIENT_FILE_REDIRECTS + 1)
  })

  it("says when the address expired, the host failed or is private, and keeps nothing", async () => {
    sent.mockResolvedValueOnce(new Response("no", { status: 403 }))
    await expect(take()).rejects.toThrow(/expired.*create_upload_link/)

    sent.mockResolvedValueOnce(new Response("no", { status: 500 }))
    await expect(take()).rejects.toThrow(/HTTP 500/)

    sent.mockRejectedValueOnce(
      new AddressBlockedError("files.oaiusercontent.com", ""),
    )
    await expect(take()).rejects.toThrow(/private or local/)

    sent.mockRejectedValueOnce(new DOMException("late", "TimeoutError"))
    await expect(take()).rejects.toThrow(/no answer within 45 seconds/)

    expect(await db().toolResult.count()).toBe(0)
  })

  it("refuses a file over the largest PCP keeps, said or not", async () => {
    await saveResourceConfig({ ...EMPTY_CONFIG, fileMb: 1 })
    const big = new Uint8Array(1024 * 1024 + 1)

    sent.mockResolvedValueOnce(pdf({ "content-length": String(big.length) }))
    await expect(take()).rejects.toThrow(/larger than PCP keeps/)
    sent.mockResolvedValueOnce(new Response(big))
    await expect(take()).rejects.toThrow(/larger than PCP keeps/)
    expect(await db().toolResult.count()).toBe(0)
  })

  it("takes the type ChatGPT gives, else the host's, else the file's own", async () => {
    sent.mockImplementation(async () =>
      pdf({ "content-type": "application/octet-stream" }),
    )
    expect((await take()).mediaType).toBe("application/pdf")
    expect((await take(URL_, { mime_type: "not a type" })).mediaType).toBe(
      "application/pdf",
    )
    expect((await take(URL_, { mime_type: "image/png" })).mediaType).toBe(
      "image/png",
    )
  })
})
