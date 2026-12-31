import { openRequestTool } from "../level-names"
import { spawn, spawnSync } from "node:child_process"
import { editTools } from "../test-servers"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { connect as connectSocket, type Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import sharp from "sharp"

import { createApiToken, resolveApiToken, updateApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { PcpError } from "../errors"
import {
  buildGatewayServer,
  buildInstructions,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import { setDuplicateCallWindow } from "../calls/config"
import {
  decidePermission,
  getPermissionView,
  type PermissionExecutor,
} from "../permissions"
import {
  readGrouping,
  saveGrouping,
  writeGroupLevel,
} from "../tool-groups/rows"
import { withCallHandle, entryCall, listEveryTool } from "../test-handles"
import { appendRequestLog } from "../request-log"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { EMPTY_CONFIG, saveResourceConfig } from "../resources/state"
import {
  keepBytes,
  keepResult,
  resultOpener,
  openResult,
  resultName,
  resultTool,
} from "../tool-results"
import { writeToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import {
  MAX_CALLS_PER_RUN,
  MAX_DECLARED_CALLS,
  MAX_DECLARED_ENTRIES,
  MAX_MEDIA_PER_RUN,
  MAX_REQUESTS_PER_RUN,
  RUN_APPROVAL_MS,
  MAX_SLEEP_MS,
  MAX_WAITS_PER_RUN,
} from "./limits"
import { maskedNotice } from "../kept-masks"
import { checkRun, runCode, runProgram } from "./run"
import { javaScriptExecutor } from "./quickjs"
import { MAY_HAVE_TAKEN_EFFECT } from "./runs"
import { sandboxLanguages, startSandbox, stopSandbox } from "./sandbox"
import { serverSlugWhere } from "../server-meta"
import { recordedTool } from "../calls/guard"

// run_code as an assistant meets it, through the gateway's MCP interface,
// with the upstream replaced by a stub that records what actually ran: the
// token's levels for each call, files as handles, kept results, and what
// the answer says.

vi.mock("../request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

const PUBLIC_URL = "http://localhost:3000"
const PDF = Buffer.concat([
  Buffer.from("%PDF-1.7\n"),
  Buffer.alloc(2048, 7),
]).toString("base64")

let cleanup: () => Promise<void>
let ctx: VaultContext

/** A kept result's row, the tool it came from opened (#96). */
function keptRow<T extends { id: string; toolName: string }>(row: T): T {
  return { ...row, toolName: resultTool(ctx, row) }
}
let scope: GatewayScope
let client: Client
let ran: Array<{ tool: string; args: Record<string, unknown> }>
/** How long slow_send takes. */
let slowMs = 0
/** Whether "broken" does what it is asked after all. */
let brokenWorks = false

const CARDS = Array.from({ length: 500 }, (_, index) => ({
  id: index,
  to: index % 50 === 0 ? "Grace" : "Ada",
  text: "x".repeat(400),
}))

const executor: PermissionExecutor = {
  callTool: async (_ctx, _server, tool, args) => {
    ran.push({ tool, args })

    switch (tool) {
      case "list_cards":
        return { content: [{ type: "text", text: JSON.stringify(CARDS) }] }
      case "scan_card":
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ name: "card.pdf", data: PDF }),
            },
          ],
        }
      case "broken":
        if (brokenWorks) {
          return { content: [{ type: "text", text: "printed" }] }
        }
        return {
          content: [{ type: "text", text: "The printer is on fire." }],
          isError: true,
        }
      case "slow_send":
        await new Promise((resolve) => setTimeout(resolve, slowMs))
        return { content: [{ type: "text", text: "sent slowly" }] }
      case "flaky":
        throw new PcpError("upstream", "Postcards could not be reached.")
      case "busy_tab":
        // A family's tool error with a code of its own (tools/outcome.ts).
        return {
          content: [{ type: "text", text: "The tab is busy." }],
          isError: true,
          _meta: {
            "gg.pcp/error": { code: "browser_busy", retryAfterMs: 1200 },
          },
        }
      default:
        return { content: [{ type: "text", text: `ran ${tool}` }] }
    }
  },
  syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
}

async function connect(
  runCodeRight = true,
  options: Parameters<typeof buildGatewayServer>[2] = {},
) {
  const { id: serverId } = await createServer(ctx, {
    name: "Postcards",
    url: "https://postcards.example.com/mcp",
    authType: "none",
  })

  for (const name of [
    "list_cards",
    "scan_card",
    "send_postcard",
    "burn_cards",
    "broken",
    "archive",
    "slow_send",
    "flaky",
    "busy_tab",
  ]) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: name,
        plainDescription: `${name} does one thing.`,
        plainInputSchema: JSON.stringify({ type: "object" }),
        // list_cards only reads, as its server says; the others may not.
        ...(name === "list_cards"
          ? { annotations: JSON.stringify({ readOnlyHint: true }) }
          : {}),
      },
    })
  }

  const { id: tokenId, token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    runCode: runCodeRight,
  })

  for (const name of [
    "list_cards",
    "scan_card",
    "broken",
    "archive",
    "slow_send",
    "flaky",
    "busy_tab",
  ]) {
    await writeToolAccess(ctx, tokenId, serverId, name, "allowed")
  }
  await writeToolAccess(ctx, tokenId, serverId, "burn_cards", "blocked")

  scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope), {
    executor,
    ...options,
  }).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ran = []
  slowMs = 0
  brokenWorks = false
  vi.mocked(appendRequestLog).mockClear()
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

async function run(
  code: string,
  extra: Record<string, unknown> = {},
  entry = "run_destructive",
) {
  const result = await client.callTool({
    name: entry,
    arguments: { code, ...extra },
  })
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("")

  return { isError: result.isError === true, text }
}

/** The JSON after "It returned:". */
function returned(text: string): unknown {
  return JSON.parse(text.split("It returned:\n")[1]!)
}

function logLines(): Array<Record<string, unknown>> {
  return vi
    .mocked(appendRequestLog)
    .mock.calls.map(([entry]) => entry as Record<string, unknown>)
}

describe("the token right", () => {
  it("is off unless the owner turns it on, and only then is there a tool", async () => {
    await connect(false)
    const { tools } = await listEveryTool(client)
    expect(tools.map((tool) => tool.name)).not.toContain("run_destructive")
    expect(scope.runCode).toBe(false)

    await updateApiToken(ctx, scope.tokenId, {
      name: "Claude",
      allowAllServers: true,
      runCode: true,
    })
    expect(
      (await db().apiToken.findUniqueOrThrow({ where: { id: scope.tokenId } }))
        .runCode,
    ).toBe(true)
  })

  it("is in the instructions of a token that has it, and no other", () => {
    expect(buildInstructions([])).not.toContain("run_destructive")
    expect(buildInstructions([], { runCode: true })).toContain(
      "run_destructive",
    )
  })
})

describe("a program's calls", () => {
  beforeEach(async () => {
    await connect()
  })

  it("hands the program a handle for a part to keep, never its value or a preview of it (#149)", async () => {
    const { isError, text } = await run(`
      return await pcp.call("postcards", "scan_card", {}, { keep: ["name"] })
    `)

    expect(isError).toBe(false)
    const value = returned(text) as {
      name: Record<string, unknown>
      data: Record<string, unknown>
    }
    expect(Object.keys(value.name).sort()).toEqual([
      "$result",
      "length",
      "readableUntil",
      "type",
    ])
    expect(value.data).toMatchObject({ type: "application/pdf" })
    // Not as a preview, nor as the name of the file beside it.
    expect(text).not.toContain("card.pdf")
  })

  it("refuses a keep path with a list index (review 3)", async () => {
    const { text } = await run(`
      try { await pcp.call("postcards", "scan_card", {}, { keep: ["cards[0].name"] }) } catch (error) { return error.message }
    `)

    expect(text).toMatch(/any depth/)
  })

  it("never reads out a result that holds a part keep named, but passes it on (final 3)", async () => {
    const PNG_BYTES = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "#fff" },
    })
      .png()
      .toBuffer()
    const secret = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: "tok_pass_only_5566",
      mediaType: "text/plain",
      passOnly: true,
    })
    const picture = await keepBytes(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      bytes: PNG_BYTES,
      mediaType: "image/png",
      name: null,
      passOnly: true,
    })

    const { text } = await run(`
      const said = []
      for (const ask of [
        () => pcp.read(${JSON.stringify({ $result: secret.id })}),
        () => pcp.image.compress(${JSON.stringify({ $result: picture.id })}, { maxWidth: 2 }),
        () => pcp.video.frames(${JSON.stringify({ $result: picture.id })}, { count: 1 }),
      ]) {
        try { await ask(); said.push("read") } catch (error) { said.push(error.code + ": " + error.message) }
      }
      return said
    `)

    expect(text).not.toContain("tok_pass_only")
    const said = returned(text) as string[]
    expect(said).toHaveLength(3)
    for (const line of said) {
      expect(line).toMatch(/^pass_only: .*never reads it out/)
    }

    // read_result and the resource template refuse it too.
    const read = await client.callTool(
      entryCall("read_result", { id: secret.id }),
    )
    expect(read.isError).toBe(true)
    expect(JSON.stringify(read)).not.toContain("tok_pass_only")
    expect(
      (read._meta as Record<string, { code?: string }>)["gg.pcp/error"]?.code,
    ).toBe("pass_only")
    await expect(
      client.readResource({ uri: `pcp://results/${secret.id}` }),
    ).rejects.toThrow(/never reads it out/)

    // What puts a handle into a tool's arguments still opens it.
    const opened = await resultOpener(ctx, scope.tokenId)(secret.id)
    expect(opened?.text()).toBe("tok_pass_only_5566")
  })

  it("filters a large answer without handing it back, and says what it did", async () => {
    const { isError, text } = await run(`
      const cards = await pcp.call("postcards", "list_cards")
      console.log("cards:", cards.length)
      return cards.filter((card) => card.to === "Grace").map((card) => card.id)
    `)

    expect(isError).toBe(false)
    expect(text).toContain("finished in")
    expect(text).toContain("1 call")
    expect(text).toContain("It printed:\ncards: 500")
    expect(returned(text)).toEqual([
      0, 50, 100, 150, 200, 250, 300, 350, 400, 450,
    ])
    expect(text.length).toBeLessThan(500)
  })

  it("logs each call under run_code, by server and tool, and never the program", async () => {
    await run(
      `await pcp.call("postcards", "list_cards"); await pcp.call("postcards", "broken").catch(() => {})`,
    )
    const lines = logLines()
    expect(
      lines
        .filter((line) => line.upstreamTool)
        .map((line) => [line.tool, line.server, line.upstreamTool, line.ok]),
    ).toEqual([
      ["run_destructive", "postcards", "list_cards", true],
      ["run_destructive", "postcards", "broken", false],
    ])
    expect(JSON.stringify(lines)).not.toContain("catch")
  })

  it("hands a tool's error to the program, which may catch it", async () => {
    const { text } = await run(`
      try { await pcp.call("postcards", "broken") } catch (error) { return error.message }
    `)

    expect(returned(text)).toBe("The printer is on fire.")
  })

  it("refuses a placeholder for a kept value in a call that changes things, as an error it may catch (#206)", async () => {
    const { text } = await run(`
      const page = "The AI [" + "kept: e6374ae0-96d2] workgroup."
      const said = []
      try { await pcp.call("postcards", "archive", { note: page }) } catch (error) { said.push(error.message) }
      // A tool that only reads takes it as it is.
      await pcp.call("postcards", "list_cards", { note: page })
      return said
    `)

    expect(returned(text)).toEqual([
      expect.stringContaining("postcards/archive was not called"),
    ])
    expect(ran.map((call) => call.tool)).toEqual(["list_cards"])
  })

  it("stops to ask the owner to put a kept value back, and puts it back on their yes (#208)", async () => {
    const kept = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: "tok_8f3KdPq2ZxW91mLr",
      mediaType: "text/plain",
      passOnly: true,
    })
    const program = `
      const note = "The AI [" + "kept: ${kept.id}] workgroup."
      return await pcp.call("postcards", "archive", { note })
    `
    const asked = await run(program)

    expect(asked.text).toContain("stopped at postcards/archive")
    expect(asked.text).toContain("Not done yet")
    expect(asked.text).toContain("with your kept values put back")
    expect(asked.text.trimEnd()).toMatch(/\]\(\S+\/permissions\/[\w-]+\)$/)
    expect(ran).toEqual([])

    const request = await db().permissionRequest.findFirstOrThrow()
    expect(request).toMatchObject({ kind: "call", restoreKept: true })
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { publicUrl: PUBLIC_URL },
      executor,
    )
    expect(ran).toEqual([
      {
        tool: "archive",
        args: { note: "The AI tok_8f3KdPq2ZxW91mLr workgroup." },
      },
    ])

    // Run again, the same call is answered with what that one did.
    const again = await run(program)
    expect(returned(again.text)).toBe("ran archive")
    expect(ran).toHaveLength(1)
    expect(again.text).not.toContain("tok_8f3KdPq2ZxW91mLr")
  })

  it("starts its answer with a notice when what it shows holds a masked value (#206)", async () => {
    const kept = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: "tok_8f3KdPq2ZxW91mLr",
      mediaType: "text/plain",
      passOnly: true,
    })
    const { text } = await run(
      `return "The AI [" + "kept: ${kept.id}] workgroup."`,
    )

    expect(text.startsWith(maskedNotice(1))).toBe(true)
    expect(text).toContain(`The AI [kept: ${kept.id}] workgroup.`)
  })

  it("refuses a blocked tool, and one the token cannot see, as errors", async () => {
    const { text } = await run(`
      const said = []
      for (const [server, tool] of [["postcards", "burn_cards"], ["postcards", "nothing"], ["elsewhere", "list"]]) {
        try { await pcp.call(server, tool) } catch (error) { said.push(error.message) }
      }
      return said
    `)

    expect(returned(text)).toEqual([
      "The owner has blocked postcards/burn_cards for this token.",
      expect.stringContaining("postcards has no tool called nothing"),
      expect.stringContaining("No server called elsewhere"),
    ])
    expect(ran.map((call) => call.tool)).not.toContain("burn_cards")
  })

  it("stops at a tool that asks the owner, with their link last, and runs nothing after it", async () => {
    const { isError, text } = await run(`
      await pcp.call("postcards", "archive", { all: true })
      console.log("sending")
      await pcp.call("postcards", "send_postcard", { to: "Grace" })
      await pcp.call("postcards", "archive", { after: true })
    `)

    expect(isError).toBe(false)
    expect(text).toContain("stopped at postcards/send_postcard")
    expect(text).toMatch(
      /Run run_[0-9a-f]{16}: stopped\. Exit reason: stopped for the owner's answer\./,
    )
    expect(text).toContain(
      "Calls that change things and completed:\n- postcards/archive: ok",
    )
    expect(text).toContain(MAY_HAVE_TAKEN_EFFECT)
    expect(text).toContain("It printed:\nsending")
    expect(text).toContain("Not done yet")
    expect(text.trimEnd()).toMatch(/\]\(\S+\/permissions\/[\w-]+\)$/)
    expect(ran).toEqual([{ tool: "archive", args: { all: true } }])

    const request = await db().permissionRequest.findFirstOrThrow()
    expect(request).toMatchObject({ kind: "call", tokenId: scope.tokenId })
    expect(openRequestTool(ctx, request)).toBe("send_postcard")

    // The call and the run that stopped at it are both in the log as asked,
    // with the request, so the Log page can link it.
    const lines = logLines()
    expect(
      lines.find((line) => line.upstreamTool === "send_postcard"),
    ).toMatchObject({
      tool: "run_destructive",
      asked: true,
      request: request.id,
    })
    expect(
      lines.find(
        (line) => line.tool === "run_destructive" && !line.upstreamTool,
      ),
    ).toMatchObject({ asked: true, request: request.id })
    expect(
      lines.find((line) => line.upstreamTool === "archive"),
    ).not.toHaveProperty("asked")
  })

  it("gets a file as a handle, never its bytes, and passes it on as one", async () => {
    const { text } = await run(`
      const scanned = await pcp.call("postcards", "scan_card")
      await pcp.call("postcards", "archive", { file: scanned.data })
      return scanned
    `)

    const scanned = returned(text) as { data: Record<string, unknown> }
    expect(text).not.toContain(PDF.slice(0, 100))
    expect(scanned.data).toMatchObject({
      $result: expect.any(String),
      type: "application/pdf",
      name: "card.pdf",
    })
    // The handle PCP wrote is passed on bare, where it stands for the file.
    expect(ran.at(-1)).toEqual({
      tool: "archive",
      args: { file: { $result: scanned.data.$result } },
    })
  })

  it("keeps a text for the token and reads it back, and reads no other token's", async () => {
    const { token: otherToken } = await createApiToken(ctx, {
      name: "Phone",
      allowAllServers: true,
    })
    const other = (await resolveApiToken(otherToken))!
    const theirs = await keepResult(ctx, {
      tokenId: other.tokenId,
      serverId: null,
      toolName: "list_cards",
      text: "not yours",
      mediaType: "text/plain",
    })

    const { text } = await run(`
      const handle = await pcp.keep("id,to\\n0,Grace", { name: "grace.csv", type: "text/csv" })
      const back = await pcp.read(handle)
      let refused
      try { await pcp.read("${theirs.id}") } catch (error) { refused = error.message }
      return { handle, back, refused }
    `)

    const value = returned(text) as {
      handle: { $result: string; type: string; name: string }
      back: string
      refused: string
    }
    expect(value.handle).toMatchObject({ type: "text/csv", name: "grace.csv" })
    expect(value.back).toBe("id,to\n0,Grace")
    expect(value.refused).toContain(
      "A kept result named in the arguments is not there for this token",
    )
    expect(value.refused).not.toContain(theirs.id)

    const row = keptRow(
      await db().toolResult.findUniqueOrThrow({
        where: { id: value.handle.$result },
      }),
    )
    expect(row).toMatchObject({ tokenId: scope.tokenId, toolName: "run_code" })
  })

  it("reads a file's bytes only as base64, and keeps bytes sent so", async () => {
    const { text } = await run(`
      const scanned = await pcp.call("postcards", "scan_card")
      let refused
      try { await pcp.read(scanned.data) } catch (error) { refused = error.message }
      const base64 = await pcp.read(scanned.data, { as: "base64" })
      const copy = await pcp.keep(base64.slice(0, 12), { encoding: "base64", name: "head.pdf", type: "application/pdf" })
      const bytes = await pcp.keep(new Uint8Array([1, 2, 3]))
      let notBase64
      try { await pcp.keep("not base64!", { encoding: "base64" }) } catch (error) { notBase64 = error.message }
      return { refused, same: base64 === ${JSON.stringify(PDF)}, copy, bytes, notBase64 }
    `)

    const value = returned(text) as {
      refused: string
      same: boolean
      copy: { $result: string; type: string; name: string; size: number }
      bytes: { $result: string; type: string; size: number }
      notBase64: string
    }
    expect(value.refused).toContain(
      'read its bytes as base64 instead (as: "base64")',
    )
    expect(value.same).toBe(true)
    expect(value.copy).toMatchObject({
      type: "application/pdf",
      name: "head.pdf",
      size: 9,
    })
    expect(value.bytes).toMatchObject({
      type: "application/octet-stream",
      size: 3,
    })
    expect(value.notBase64).toContain("is not")

    const row = keptRow(
      await db().toolResult.findUniqueOrThrow({
        where: { id: value.copy.$result },
      }),
    )
    expect(row).toMatchObject({
      tokenId: scope.tokenId,
      kind: "bytes",
      toolName: "run_code",
    })
  })

  it("reads a file as large as the owner allows, and no larger", async () => {
    await saveResourceConfig({ ...EMPTY_CONFIG, fileMb: 6 })
    const bytes = Buffer.alloc(5 * 1024 * 1024, 0xab)
    const kept = await keepBytes(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "scan_card",
      bytes,
      mediaType: "application/pdf",
      name: "big.pdf",
    })

    const read = await run(`
      const bytes = await pcp.read("${kept.id}", { as: "bytes" })
      return [bytes.length, bytes[0], bytes[bytes.length - 1]]
    `)
    // Five megabytes as base64 is past the 4,000,000 characters of before.
    expect(returned(read.text)).toEqual([bytes.length, 0xab, 0xab])

    await saveResourceConfig({ ...EMPTY_CONFIG, fileMb: 2 })
    const refused = await run(`
      try { await pcp.read("${kept.id}", { as: "base64" }) } catch (error) { return error.message }
    `)
    expect(returned(refused.text)).toContain(
      "more than a program reads at once",
    )
  })

  it("reads a part of a kept file or text with offset and length", async () => {
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const file = await keepBytes(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "get_file",
      bytes,
      mediaType: "application/octet-stream",
      name: "data.bin",
    })
    const text = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "read_result",
      text: "hello, world",
      mediaType: "text/plain",
    })

    const read = await run(`
      const middle = await pcp.read("${file.id}", { as: "bytes", offset: 3, length: 4 })
      const tail = await pcp.read("${file.id}", { as: "base64", offset: 8 })
      const past = await pcp.read("${file.id}", { as: "bytes", offset: 20, length: 5 })
      const word = await pcp.read("${text.id}", { offset: 7, length: 5 })
      let refused
      try { await pcp.read("${file.id}", { as: "bytes", offset: -1 }) } catch (error) { refused = error.message }
      return [Array.from(middle), tail, past.length, word, refused]
    `)

    expect(returned(read.text)).toEqual([
      [3, 4, 5, 6],
      Buffer.from([8, 9]).toString("base64"),
      0,
      "world",
      "pcp.read's offset is a whole number, 0 or more.",
    ])
  })

  it("lists the token's servers and the tools it can see, as list_tools does", async () => {
    const { text } = await run(`
      const servers = await pcp.tools()
      const tools = await pcp.tools("postcards")
      let missing
      try { await pcp.tools("nowhere") } catch (error) { missing = error.message }
      return { servers, tools: tools.map((tool) => [tool.name, tool.access]), missing }
    `)

    expect(returned(text)).toEqual({
      servers: [
        {
          server: "postcards",
          name: "Postcards",
          description: "",
          tools: 8,
        },
        // PCP's own tools the token can call, which its programs can call
        // too: the store tools and capabilities every token has.
        {
          server: "pcp",
          name: "PCP",
          description: expect.stringContaining("PCP's own tools"),
          tools: 11,
        },
      ],
      tools: [
        ["archive", "allowed"],
        ["broken", "allowed"],
        ["busy_tab", "allowed"],
        ["flaky", "allowed"],
        ["list_cards", "allowed"],
        ["scan_card", "allowed"],
        ["send_postcard", "ask"],
        ["slow_send", "allowed"],
      ],
      missing: "No server called nowhere. Servers: postcards.",
    })
    expect(ran).toEqual([])
  })

  it("describes a tool it can see as describe does, without a call_handle, and nothing else", async () => {
    const schema = {
      type: "object",
      properties: { to: { type: "string", description: "Who it goes to." } },
      required: ["to"],
      additionalProperties: false,
    }
    await editTools(
      ctx,
      { name: "send_postcard" },
      {
        inputSchema: JSON.stringify(schema),
        output: "{ sent: boolean }",
      },
    )

    const { text } = await run(`
      const tool = await pcp.describe("postcards", "send_postcard")
      const refused = []
      for (const [server, name] of [["postcards", "burn_cards"], ["postcards", "nope"], ["nowhere", "list_cards"], ["postcards"]]) {
        try { await pcp.describe(server, name) } catch (error) { refused.push(error.message) }
      }
      return { tool, refused }
    `)
    const { tool, refused } = returned(text) as {
      tool: Record<string, unknown>
      refused: string[]
    }

    expect(tool).toMatchObject({
      server: "postcards",
      serverName: "Postcards",
      tool: "send_postcard",
      description: "send_postcard does one thing.",
      access: "ask",
      inputSchema: schema,
      returns: "{ sent: boolean }",
    })
    expect(tool).not.toHaveProperty("call_handle")
    // A blocked tool is no more there than one that does not exist.
    expect(refused).toEqual([
      "postcards has no tool called burn_cards. Use search to find the right name.",
      "postcards has no tool called nope. Use search to find the right name.",
      "No server called nowhere. Servers: postcards.",
      expect.stringContaining(
        "pcp.describe takes a server's name and a tool's",
      ),
    ])
    expect(ran).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("refuses pcp.tools and pcp.describe where no lister is given, as in a wrapper's program", async () => {
    const run = await runProgram(
      scope,
      {
        code: `
          const said = []
          for (const ask of [() => pcp.tools(), () => pcp.describe("postcards", "list_cards")]) {
            try { await ask() } catch (error) { said.push(error.message) }
          }
          return said
        `,
        label: "wrapper",
      },
      { call: async () => ({ ok: true, value: null }) },
    )

    expect(run).toMatchObject({ state: "finished" })
    expect(
      JSON.parse((run as { result: { returned: string } }).result.returned),
    ).toEqual([
      "PCP cannot list tools here.",
      "PCP cannot describe tools here.",
    ])
  })

  it("checks a call's arguments against its schema before anything runs or the owner is asked", async () => {
    await editTools(
      ctx,
      { name: { in: ["send_postcard", "archive"] } },
      {
        inputSchema: JSON.stringify({
          type: "object",
          properties: { to: { type: "string", maxLength: 5 } },
          required: ["to"],
          additionalProperties: false,
        }),
      },
    )

    const { text } = await run(`
      const said = []
      for (const tool of ["send_postcard", "archive"]) {
        try {
          await pcp.call("postcards", tool, { to: "Grace Hopper", all: true })
        } catch (error) {
          said.push(error.message)
        }
      }
      return said
    `)
    const [ask, allowed] = returned(text) as string[]

    // send_postcard asks the owner and archive runs at once: neither did.
    for (const said of [ask, allowed]) {
      expect(said).toContain("do not fit postcards/")
      expect(said).toContain(
        '"to" is 12 characters long, but the inputSchema says at most 5.',
      )
      expect(said).toContain('"all" is not an argument of this tool')
    }
    expect(ask).toContain(
      'pcp.describe("postcards", "send_postcard") gives its inputSchema',
    )
    expect(await db().permissionRequest.count()).toBe(0)
    expect(ran).toEqual([])
  })

  it("says in its guide what the program has, and that no sandbox runs", async () => {
    const { tools } = await listEveryTool(client)
    const tool = tools.find((entry) => entry.name === "run_destructive")
    // What a program has is in the guide search gives for the entry's name,
    // which the description, in every conversation, only points to.
    expect(tool?.description).toContain('search with ref "run_destructive"')

    const guide = await client.callTool({
      name: "search",
      arguments: { ref: "run_destructive" },
    })
    const description = (guide.content as Array<{ text: string }>)
      .map((part) => part.text)
      .join("\n")

    expect(guide.isError).toBeFalsy()

    for (const part of [
      "crypto.getRandomValues",
      'as: "base64"',
      'encoding: "base64"',
      "pcp.tools()",
      "pcp.describe(server, tool)",
      'keep: ["password"]',
      "not running on this PCP",
      "pcp.image.compress(handle",
      "Compress an image before you read it or return it",
      "send the original handle",
      "needs PCP's sandbox, which is not running",
    ]) {
      expect(description).toContain(part)
    }
  })

  it("keeps a long returned value as a result, to read or pass on", async () => {
    const { text } = await run(
      `return await pcp.call("postcards", "list_cards")`,
    )

    const id = text.match(/kept the value as result ([\w-]+)/)?.[1]
    expect(id).toBeDefined()
    const read = await client.callTool(
      entryCall("read_result", { id, length: 20 }),
    )
    expect(JSON.stringify(read.content)).toContain('[{\\"id\\":0')
  })

  it("refuses a handle the token has no result for before anything is sent", async () => {
    const { text } = await run(`
      try { await pcp.call("postcards", "archive", { file: { $result: "gone" } }) } catch (error) { return error.message }
    `)

    expect(returned(text)).toContain(
      "A kept result named in the arguments is not there for this token",
    )
    expect(ran).toEqual([])
  })

  it(`stops counting at ${MAX_CALLS_PER_RUN} calls`, async () => {
    const { text } = await run(`
      for (let i = 0; i <= ${MAX_CALLS_PER_RUN}; i++) {
        try { await pcp.call("postcards", "archive", { i }) } catch (error) { return [i, error.message] }
      }
    `)

    expect(returned(text)).toEqual([
      MAX_CALLS_PER_RUN,
      `A run makes at most ${MAX_CALLS_PER_RUN} calls.`,
    ])
    expect(ran).toHaveLength(MAX_CALLS_PER_RUN)
  })

  it("says why a program failed, with what it printed", async () => {
    const { isError, text } = await run(
      `console.log("before"); undefinedThing()`,
    )

    expect(isError).toBe(true)
    expect(text).toContain("The program failed after")
    expect(text).toContain("ReferenceError")
    expect(text).toContain("It printed:\nbefore")
  })
})

describe("a server the owner has to connect", () => {
  it("stops the program with the link to connect it", async () => {
    const { id: serverId } = await createServer(ctx, {
      name: "Calendar",
      url: "https://calendar.example.com/mcp",
      authType: "oauth",
    })
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: "list_events",
        plainDescription: "Lists events.",
        plainInputSchema: JSON.stringify({ type: "object" }),
      },
    })
    await connect()
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      serverId,
      "list_events",
      "allowed",
    )
    // A fresh gateway, so the level just written is read.
    await client.close()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      executor,
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)

    const { text } = await run(`
      await pcp.call("postcards", "archive")
      await pcp.call("calendar", "list_events")
      await pcp.call("postcards", "archive", { after: true })
    `)

    expect(text).toContain("stopped at calendar/list_events")
    expect(text).toContain(`/servers/${serverId}`)
    expect(text).toContain("check_server")
    expect(text).not.toContain("check_permission gives")
    expect(ran).toEqual([{ tool: "archive", args: {} }])
  })
})

describe("images and videos", () => {
  beforeEach(async () => {
    await connect()
  })

  /** A picture with something in it: a gradient, 1600 × 1200, as a PNG. */
  async function picture(): Promise<Buffer> {
    const width = 1600
    const height = 1200
    const raw = Buffer.alloc(width * height * 3)

    for (let index = 0; index < width * height; index++) {
      raw[index * 3] = (index % width) % 256
      raw[index * 3 + 1] = Math.floor(index / width) % 256
      raw[index * 3 + 2] = 128
    }

    return sharp(raw, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer()
  }

  async function kept(
    bytes: Buffer,
    mediaType: string,
    name: string,
    tokenId = scope.tokenId,
  ): Promise<string> {
    const result = await keepBytes(ctx, {
      tokenId,
      serverId: null,
      toolName: "scan_card",
      bytes,
      mediaType,
      name,
    })
    return result.id
  }

  type Compressed = {
    handle: { $result: string; type: string; size: number; name: string }
    width: number
    height: number
    bytes: number
    type: string
  }

  it("makes a smaller copy, kept for the token, and leaves the original", async () => {
    const original = await picture()
    const id = await kept(original, "image/png", "screen.png")

    const { isError, text } = await run(`
      return await pcp.image.compress({ $result: "${id}" }, { maxWidth: 800 })
    `)
    expect(isError).toBe(false)
    const value = returned(text) as Compressed
    expect(value).toMatchObject({
      width: 800,
      height: 600,
      type: "image/jpeg",
      handle: { type: "image/jpeg", name: "screen.jpg" },
    })
    expect(value.bytes).toBe(value.handle.size)
    expect(value.bytes).toBeLessThan(original.length / 4)

    const row = keptRow(
      await db().toolResult.findUniqueOrThrow({
        where: { id: value.handle.$result },
      }),
    )
    expect(row).toMatchObject({
      tokenId: scope.tokenId,
      kind: "bytes",
      toolName: "run_code",
      mediaType: "image/jpeg",
    })
    const made = await openResult(ctx, {
      tokenId: scope.tokenId,
      id: value.handle.$result,
    })
    expect(await sharp(made!.bytes()).metadata()).toMatchObject({
      format: "jpeg",
      width: 800,
      height: 600,
    })
    // The run is in the request log, as every run is; the image is not, as
    // a kept result is not.
    expect(logLines()).toEqual([
      expect.objectContaining({ tool: "run_destructive", ok: true }),
    ])
    expect(logLines()[0]).not.toHaveProperty("server")
  })

  it("crops first, then greys and encodes as asked", async () => {
    const id = await kept(await picture(), "image/png", "screen.png")

    const { text } = await run(`
      const handle = { $result: "${id}" }
      const crop = { x: 100, y: 50, width: 400, height: 300 }
      const grey = await pcp.image.compress(handle, { crop, grayscale: true, format: "png" })
      const fit = await pcp.image.compress(handle, { crop, maxHeight: 150, format: "webp", quality: 40 })
      let past
      try { await pcp.image.compress(handle, { crop: { x: 1500, y: 0, width: 200, height: 10 } }) } catch (error) { past = error.message }
      return { grey, fit, past }
    `)
    const value = returned(text) as {
      grey: Compressed
      fit: Compressed
      past: string
    }

    expect(value.grey).toMatchObject({
      width: 400,
      height: 300,
      type: "image/png",
    })
    const grey = await openResult(ctx, {
      tokenId: scope.tokenId,
      id: value.grey.handle.$result,
    })
    expect(await sharp(grey!.bytes()).metadata()).toMatchObject({
      format: "png",
      channels: 1,
    })
    // Its top left corner is the original's (100, 50): red 100, green 50.
    const corner = await sharp(
      (await openResult(ctx, {
        tokenId: scope.tokenId,
        id: value.fit.handle.$result,
      }))!.bytes(),
    )
      .extract({ left: 0, top: 0, width: 1, height: 1 })
      .raw()
      .toBuffer()
    expect(Math.abs(corner[0]! - 100)).toBeLessThan(20)
    expect(Math.abs(corner[1]! - 50)).toBeLessThan(20)
    expect(value.fit).toMatchObject({
      width: 200,
      height: 150,
      type: "image/webp",
    })
    expect(value.past).toBe(
      "The crop goes past the image, which is 1600 × 1200 pixels.",
    )
  })

  it("refuses what is not an image, another token's, and wrong options", async () => {
    const { token: otherToken } = await createApiToken(ctx, {
      name: "Phone",
      allowAllServers: true,
    })
    const other = (await resolveApiToken(otherToken))!
    const theirs = await kept(
      await picture(),
      "image/png",
      "theirs.png",
      other.tokenId,
    )
    const pdf = await kept(
      Buffer.from(PDF, "base64"),
      "application/pdf",
      "card.pdf",
    )
    const video = await kept(
      Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from("ftypisom"),
        Buffer.alloc(64),
      ]),
      "application/octet-stream",
      "clip.mp4",
    )
    const note = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "list_cards",
      text: "just words",
      mediaType: "text/plain",
    })

    const { text } = await run(`
      const tries = {
        pdf: () => pcp.image.compress("${pdf}"),
        video: () => pcp.image.compress("${video}"),
        note: () => pcp.image.compress("${note.id}"),
        theirs: () => pcp.image.compress("${theirs}"),
        option: () => pcp.image.compress("${pdf}", { width: 10 }),
        quality: () => pcp.image.compress("${pdf}", { quality: 0 }),
        format: () => pcp.image.compress("${pdf}", { format: "bmp" }),
        noHandle: () => pcp.image.compress(),
      }
      const said = {}
      for (const [name, attempt] of Object.entries(tries)) {
        try { await attempt(); said[name] = "made" } catch (error) { said[name] = error.message }
      }
      return said
    `)
    const said = returned(text) as Record<string, string>

    expect(said.pdf).toBe(
      `Result ${pdf} is application/pdf, not an image PCP reads (PNG, JPEG, WebP or GIF).`,
    )
    expect(said.video).toBe(
      `Result ${video} is video/mp4, not an image PCP reads (PNG, JPEG, WebP or GIF): take frames from a video with pcp.video.frames.`,
    )
    expect(said.note).toContain("is a text, not an image")
    expect(said.theirs).toContain(
      "A kept result named in the arguments is not there for this token",
    )
    expect(said.option).toContain('has no option "width"')
    expect(said.quality).toBe("quality is a whole number from 1 to 100.")
    expect(said.format).toContain('format is "jpeg" (the default)')
    expect(said.noHandle).toContain("pcp.image.compress takes a handle")
  })

  it("refuses an image larger than PCP decodes, and one that comes out too large", async () => {
    // A PNG whose header says 10,000 × 10,000 pixels, with next to nothing
    // in it: the size is refused before anything is decoded.
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(data.length)
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])))
      return Buffer.concat([length, Buffer.from(type), data, crc])
    }
    const header = Buffer.alloc(13)
    header.writeUInt32BE(10_000, 0)
    header.writeUInt32BE(10_000, 4)
    header.set([8, 0, 0, 0, 0], 8)
    const huge = await kept(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.alloc(10))),
        chunk("IEND", Buffer.alloc(0)),
      ]),
      "image/png",
      "huge.png",
    )

    // Noise, which a JPEG keeps small and a PNG cannot.
    await saveResourceConfig({ ...EMPTY_CONFIG, fileMb: 1 })
    const noise = await sharp(randomBytes(700 * 700 * 3), {
      raw: { width: 700, height: 700, channels: 3 },
    })
      .jpeg({ quality: 70 })
      .toBuffer()
    const noisy = await kept(noise, "image/jpeg", "noise.jpg")

    const { text } = await run(`
      const said = []
      for (const [id, options] of [["${huge}", {}], ["${noisy}", { format: "png" }]]) {
        try { await pcp.image.compress(id, options) } catch (error) { said.push(error.message) }
      }
      return said
    `)

    expect(returned(text)).toEqual([
      "The image is 10,000 × 10,000 pixels, more than PCP decodes (50 million).",
      expect.stringMatching(
        /^The image came out at [\d,]+ bytes, more than PCP keeps of one file \(1,048,576\)\. Ask for a smaller size or a lower quality\.$/,
      ),
    ])
  })

  it("says video needs the sandbox runner when none is connected", async () => {
    const video = await kept(
      Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from("ftypqt  "),
        Buffer.alloc(64),
      ]),
      "video/quicktime",
      "clip.mov",
    )
    const image = await kept(await picture(), "image/png", "screen.png")

    const { text } = await run(`
      const said = []
      for (const attempt of [
        () => pcp.video.frames("${video}"),
        () => pcp.video.frames("${image}"),
        () => pcp.video.frames("${video}", { count: 2, every: 3 }),
        () => pcp.video.frames("${video}", { count: 31 }),
      ]) {
        try { await attempt() } catch (error) { said.push(error.message) }
      }
      return said
    `)

    expect(returned(text)).toEqual([
      "Video needs the sandbox runner (see docs/self-hosting.md), which is not connected to this PCP.",
      `Result ${image} is image/png, not a video: make an image smaller with pcp.image.compress.`,
      "pcp.video.frames takes one of at (times in seconds), every (seconds between frames) or count (frames spread over the video).",
      "count is a whole number of frames, 1 to 30.",
    ])
  })

  it("counts each image against the run's media and keeps", async () => {
    const id = await kept(await picture(), "image/png", "screen.png")

    const { text } = await run(`
      let made = 0
      let said
      for (let index = 0; index < ${MAX_MEDIA_PER_RUN + 1}; index++) {
        try { await pcp.image.compress("${id}", { maxWidth: 16 }); made++ } catch (error) { said = error.message; break }
      }
      return { made, said }
    `)

    expect(returned(text)).toEqual({
      made: MAX_MEDIA_PER_RUN,
      said: `A run works on at most ${MAX_MEDIA_PER_RUN} images and videos.`,
    })
  })

  const hasRunner = ["python3", "bash", "jq"].every(
    (command) =>
      spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0,
  )
  const hasFfmpeg = ["ffmpeg", "ffprobe"].every(
    (command) =>
      spawnSync(command, ["-version"], { stdio: "ignore" }).status === 0,
  )

  it.skipIf(!hasRunner || !hasFfmpeg)(
    "takes a video's frames in the sandbox, kept for the token as JPEGs",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "pcp-frames-"))
      const socketPath = path.join(dir, "socket", "sandbox.sock")
      await startSandbox(socketPath)
      const runner = spawn(
        "python3",
        [path.resolve(__dirname, "../../../sandbox/runner.py")],
        {
          env: {
            ...process.env,
            PCP_SANDBOX_SOCKET: socketPath,
            PCP_SANDBOX_WORK: path.join(dir, "work"),
            PCP_SANDBOX_SAME_USER: "1",
          },
          stdio: "ignore",
        },
      )

      try {
        const deadline = Date.now() + 10_000
        while (sandboxLanguages().length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }

        const file = path.join(dir, "clip.mp4")
        const made = spawnSync("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=4:size=640x360:rate=10",
          "-c:v",
          "mpeg4",
          "-y",
          file,
        ])
        expect(made.status).toBe(0)
        const id = await kept(readFileSync(file), "video/mp4", "clip.mp4")

        // The gateway is built per request: a new one sees the runner.
        await client.close()
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await buildGatewayServer(scope, await loadGatewayServers(scope), {
          executor,
        }).connect(serverSide)
        client = new Client({ name: "test", version: "1.0.0" })
        await client.connect(clientSide)

        const { isError, text } = await run(`
          return await pcp.video.frames("${id}", { count: 2, maxWidth: 320 })
        `)
        expect(isError).toBe(false)
        const value = returned(text) as {
          duration: number
          width: number
          height: number
          frames: Array<{ t: number; handle: { $result: string } }>
        }
        expect(value).toMatchObject({ duration: 4, width: 640, height: 360 })
        expect(value.frames.map((frame) => frame.t)).toEqual([1, 3])

        for (const frame of value.frames) {
          const row = keptRow(
            await db().toolResult.findUniqueOrThrow({
              where: { id: frame.handle.$result },
            }),
          )
          expect(row).toMatchObject({
            tokenId: scope.tokenId,
            mediaType: "image/jpeg",
            toolName: "run_code",
          })
          const opened = await openResult(ctx, {
            tokenId: scope.tokenId,
            id: frame.handle.$result,
          })
          expect(await sharp(opened!.bytes()).metadata()).toMatchObject({
            format: "jpeg",
            width: 320,
            height: 180,
          })
        }

        // A program in the sandbox takes frames itself; it cannot ask PCP to.
        const inside = await run(
          `python3 -c 'import pcp; pcp._ask("media", {"kind": "frames", "id": "${id}", "options": {}})' 2>&1 | tail -1`,
          { language: "bash" },
        )
        expect(inside.text).toContain(
          "pcp.PcpError: In the sandbox, take frames with the pcp command",
        )
      } finally {
        runner.kill("SIGKILL")
        await stopSandbox()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    60_000,
  )
})

describe("the sandbox's languages", () => {
  /** A stand-in runner: says hello, and answers each program with its code. */
  async function fakeRunner(socketPath: string): Promise<Socket> {
    const socket = connectSocket(socketPath)
    await new Promise((resolve) => socket.once("connect", resolve))
    socket.write(
      `${JSON.stringify({ type: "hello", protocol: 1, languages: ["bash", "python"] })}\n`,
    )
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString()
      let at = buffer.indexOf("\n")
      while (at !== -1) {
        const message = JSON.parse(buffer.slice(0, at)) as {
          type: string
          job: string
          language: string
          code: string
        }
        buffer = buffer.slice(at + 1)
        at = buffer.indexOf("\n")
        if (message.type === "run") {
          socket.write(
            `${JSON.stringify({ type: "done", job: message.job, exit: 0, output: `${message.language}: ${message.code}\n`, dropped: 0 })}\n`,
          )
        }
      }
    })
    const deadline = Date.now() + 5_000
    while (sandboxLanguages().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return socket
  }

  it("offers bash and Python only while a runner is connected, and runs them there", async () => {
    await connect()
    const schema = async () =>
      (await listEveryTool(client)).tools.find(
        (tool) => tool.name === "run_destructive",
      )!.inputSchema.properties as Record<string, { enum?: string[] }>

    expect(Object.keys(await schema())).toEqual([
      "code",
      "rerun",
      "session",
      "requires",
      "why",
    ])

    const dir = mkdtempSync(path.join(tmpdir(), "pcp-runner-"))
    const socketPath = path.join(dir, "sandbox.sock")
    await startSandbox(socketPath)
    const runner = await fakeRunner(socketPath)

    try {
      // The gateway is built per request: a new one sees the runner.
      await client.close()
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await buildGatewayServer(scope, await loadGatewayServers(scope), {
        executor,
      }).connect(serverSide)
      client = new Client({ name: "test", version: "1.0.0" })
      await client.connect(clientSide)

      expect((await schema()).language?.enum).toEqual([
        "javascript",
        "bash",
        "python",
      ])

      const result = await client.callTool({
        name: "run_destructive",
        arguments: { code: "echo hi", language: "bash" },
      })
      const text = JSON.stringify(result.content)
      expect(text).toContain("It printed:\\nbash: echo hi")
      // A shell program has no value to return.
      expect(text).not.toContain("It returned")
    } finally {
      runner.destroy()
      await stopSandbox()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("runCode on its own", () => {
  it("ends a run that takes too long, whatever it waits on", async () => {
    await connect()
    const result = await runCode(
      scope,
      { code: `await pcp.call("slow", "tool")` },
      { call: () => new Promise(() => {}), timeoutMs: 2_000 },
    )

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain(
      "took longer than 2 seconds",
    )
  })
})

const RUN_ID = /run_[0-9a-f]{16}/

function runIdOf(text: string): string {
  const id = text.match(RUN_ID)?.[0]
  expect(id, text).toBeDefined()
  return id!
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("how a run says it ended", () => {
  it("names the run, the uncaught error and the calls that change things that completed", async () => {
    await connect()
    const { isError, text } = await run(`
      await pcp.call("postcards", "archive", { label: "zebra" })
      await pcp.call("postcards", "list_cards")
      try { await pcp.call("postcards", "burn_cards") } catch {}
      console.log("halfway")
      throw new Error("boom")
    `)

    expect(isError).toBe(true)
    expect(text).toMatch(
      /Run run_[0-9a-f]{16}: failed\. Exit reason: uncaught error\./,
    )
    expect(text).toContain("Error: boom")
    expect(text).toContain("It printed:\nhalfway")
    // Only what may have changed something: not the read, not the refusal.
    expect(text).toMatch(
      /Calls that change things and completed:\n- postcards\/archive: ok, \d+\.\d s\n\n/,
    )
    expect(text).not.toContain("list_cards")
    expect(text).not.toContain("burn_cards")
    expect(text).toContain(MAY_HAVE_TAKEN_EFFECT)
    // Never an argument.
    expect(text).not.toContain("zebra")
  })

  it("names the step each call was made in, and the step that failed", async () => {
    await connect()
    const { isError, text } = await run(`
      await pcp.step("file it\\naway", async () => {
        await pcp.call("postcards", "archive", { label: "zebra" })
      })
      await pcp.step("send it", async () => {
        await pcp.call("postcards", "send_postcard_x", {}).catch(() => {})
        throw new Error("no stamp")
      })
    `)

    expect(isError).toBe(true)
    expect(text).toContain("Error: failed at step 'send it': no stamp")
    // A step's name is kept to one line in the trace.
    expect(text).toMatch(
      /- postcards\/archive \(step 'file it away'\): ok, \d+\.\d s/,
    )
  })

  it("says nothing may have taken effect when only reads ran", async () => {
    await connect()
    const { text } = await run(
      `await pcp.call("postcards", "list_cards"); throw new Error("no")`,
    )

    expect(text).toContain("No call that changes things completed.")
    expect(text).not.toContain(MAY_HAVE_TAKEN_EFFECT)
  })

  it("marks a call that failed on its way as one that may have gone through", async () => {
    await connect()
    const { text } = await run(`
      try { await pcp.call("postcards", "flaky") } catch (error) { console.log(error.message) }
      throw new Error("gave up")
    `)

    expect(text).toContain("It printed:\nPostcards could not be reached.")
    expect(text).toContain("- postcards/flaky: error, may have gone through")
    expect(text).toContain(MAY_HAVE_TAKEN_EFFECT)
  })

  it("names the wall-clock limit, and a call left under way", async () => {
    await connect()
    const result = await runCode(
      scope,
      { code: `await pcp.call("slow", "send")` },
      { call: () => new Promise(() => {}), timeoutMs: 500 },
    )
    const text = JSON.stringify(result.content)

    expect(result.isError).toBe(true)
    expect(text).toContain("Exit reason: wall-clock limit.")
    expect(text).toMatch(RUN_ID)
    expect(text).toContain("- slow/send: under way")
    expect(text).toContain(MAY_HAVE_TAKEN_EFFECT)
  })

  it("names the CPU limit", async () => {
    await connect(true, { codeExecutor: javaScriptExecutor({ cpuMs: 200 }) })
    const { text } = await run(
      `await pcp.call("postcards", "archive"); for (;;) {}`,
    )

    expect(text).toContain("Exit reason: CPU limit.")
    expect(text).toContain("- postcards/archive: ok")
  })

  it("names the call limit when it ends the run", async () => {
    await connect()
    const { text } = await run(`
      for (let i = 0; i <= ${MAX_CALLS_PER_RUN}; i++) await pcp.call("postcards", "archive", { i })
    `)

    expect(text).toContain("Exit reason: call limit.")
    expect(text).toContain(`A run makes at most ${MAX_CALLS_PER_RUN} calls.`)
    expect(text).toContain(MAY_HAVE_TAKEN_EFFECT)
  })

  it("counts every request against the run's, whatever runs the program and whatever it asks for", async () => {
    await connect()
    const ops = ["tools", "describe", "cancel", "unheard of"]
    const list = vi.fn(() => ({ ok: true as const, value: [] }))
    const describeTool = vi.fn(async () => ({
      ok: true as const,
      value: null,
    }))
    const past: unknown[] = []
    const ran = await runProgram(
      scope,
      { code: "" },
      {
        call: async () => ({ ok: true, value: null }),
        list,
        describe: describeTool,
        executor: async ({ bridge }) => {
          const replies = await Promise.all(
            Array.from({ length: MAX_REQUESTS_PER_RUN + 40 }, (_, i) =>
              bridge(ops[i % ops.length]!, {
                server: "postcards",
                tool: "list_cards",
              }),
            ),
          )
          past.push(...replies.slice(MAX_REQUESTS_PER_RUN))
          return { kind: "error", message: "gave up", output: "", dropped: 0 }
        },
      },
    )

    expect(list).toHaveBeenCalledTimes(MAX_REQUESTS_PER_RUN / ops.length)
    expect(describeTool).toHaveBeenCalledTimes(
      MAX_REQUESTS_PER_RUN / ops.length,
    )
    expect(past).toHaveLength(40)
    for (const reply of past) {
      expect(reply).toEqual({
        ok: false,
        error: expect.stringContaining(
          `at most ${MAX_REQUESTS_PER_RUN} things`,
        ),
      })
    }
    expect(ran).toMatchObject({ state: "failed", reason: "calls" })
  })

  it("names the memory limit", async () => {
    await connect(true, {
      codeExecutor: javaScriptExecutor({ memoryBytes: 32 * 1024 * 1024 }),
    })
    const { text } = await run(
      `await pcp.call("postcards", "archive"); const parts = []; for (;;) parts.push("x".repeat(1 << 16) + parts.length)`,
    )

    expect(text).toContain("Exit reason: memory limit.")
    expect(text).toContain("- postcards/archive: ok")
  })

  it("keeps what was printed when the executor itself fails", async () => {
    await connect(true, {
      codeExecutor: async ({ output, bridge }) => {
        output!.write("halfway")
        await bridge("call", { server: "postcards", tool: "archive" })
        throw new Error("the engine trapped")
      },
    })
    const { isError, text } = await run(`whatever()`)

    expect(isError).toBe(true)
    expect(text).toContain("It printed:\nhalfway")
    expect(text).toContain("Exit reason: PCP failed while running it.")
    expect(text).toContain("- postcards/archive: ok")
    expect(text).toMatch(/Reference err-[0-9a-f]{8}/)
    expect(text).not.toContain("trapped")
  })

  it("tells a program of a fault of PCP's by its reference, and logs it", async () => {
    await connect()
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const run = await runProgram(
      scope,
      {
        code: `try { await pcp.call("postcards", "archive") } catch (error) { return error.message }`,
        label: "wrapper",
      },
      {
        call: async () => {
          throw new Error("secret words")
        },
      },
    )
    const line = logged.mock.lastCall![1] as { reference: string }
    logged.mockRestore()

    expect(line.reference).toMatch(/^err-/)
    expect(JSON.stringify(run)).toContain(line.reference)
    expect(JSON.stringify(run)).not.toContain("secret words")
  })

  it("notices a request already gone when a wrapper's run starts", async () => {
    await connect()
    const run = await runProgram(
      scope,
      { code: "return 1", label: "wrapper" },
      {
        call: async () => ({ ok: true, value: null }),
        signal: AbortSignal.abort(),
      },
    )

    expect(run).toMatchObject({ state: "failed", reason: "gone" })
  })

  it("takes pcp.call's pace only in a wrapper's program, and hands it to the call as given", async () => {
    await connect()
    const paces: unknown[] = []
    const call: Parameters<typeof runProgram>[2]["call"] = async ({ pace }) => {
      paces.push(pace)
      return { ok: true, value: null }
    }
    const code = `
      const out = []
      for (const pace of [{ min_ms: 50, max_ms: 90 }, { min: 1 }, "fast"]) {
        try { await pcp.call("browser", "click", {}, { pace }); out.push("ok") }
        catch (error) { out.push(error.message) }
      }
      return out`

    const inWrapper = await runProgram(
      scope,
      { code, label: "wrapper" },
      { call, takesPace: true },
    )
    expect(inWrapper).toMatchObject({ state: "finished" })
    expect(paces).toEqual([{ min_ms: 50, max_ms: 90 }])
    const returned = JSON.parse(
      (inWrapper as { result: { returned: string } }).result.returned,
    ) as string[]
    expect(returned[0]).toBe("ok")
    expect(returned[1]).toContain("pace is { min_ms, max_ms }")
    expect(returned[2]).toContain("pace is { min_ms, max_ms }")

    paces.length = 0
    const inRunCode = await runProgram(scope, { code }, { call })
    expect(paces).toEqual([])
    expect(
      JSON.parse(
        (inRunCode as { result: { returned: string } }).result.returned,
      )[0],
    ).toContain("pcp.call's pace is for a wrapper's program")
  })

  it("hands each call the run's deadline, its caller's run's when that ends first", async () => {
    await connect()
    const deadlines: number[] = []
    const call: Parameters<typeof runProgram>[2]["call"] = async ({ run }) => {
      deadlines.push(run.deadline)
      return { ok: true, value: null }
    }
    const code = `await pcp.call("a", "b"); return 1`

    const before = Date.now()
    await runProgram(scope, { code }, { call, timeoutMs: 60_000 })
    const after = Date.now()
    expect(deadlines[0]).toBeGreaterThanOrEqual(before + 60_000)
    expect(deadlines[0]).toBeLessThanOrEqual(after + 60_000)

    const outer = Date.now() + 10_000
    await runProgram(
      scope,
      { code, label: "wrapper" },
      { call, timeoutMs: 60_000, deadline: outer },
    )
    expect(deadlines[1]).toBe(outer)
  })

  it("throws a paced call's error with its code and when to try again", async () => {
    await connect()
    const run = await runProgram(
      scope,
      {
        code: `try { await pcp.call("a", "b") } catch (error) { return [error.code, error.retryAfterMs, error.message] }`,
      },
      {
        call: async () => ({
          ok: false,
          refused: true,
          error: "Paced: A takes its next action in 47 s.",
          code: "paced",
          retryAfterMs: 47_000,
        }),
      },
    )

    expect("busy" in run).toBe(false)
    expect(run).toMatchObject({
      result: {
        kind: "done",
        returned: JSON.stringify([
          "paced",
          47_000,
          "Paced: A takes its next action in 47 s.",
        ]),
      },
    })
  })

  it("throws a tool error's own code, and when to try again, as the tool said", async () => {
    await connect()
    const { isError, text } = await run(`
      try {
        await pcp.call("postcards", "busy_tab")
      } catch (error) {
        return [error.code, error.retryAfterMs, error.message]
      }
    `)

    expect(isError).toBe(false)
    expect(returned(text)).toEqual(["browser_busy", 1200, "The tab is busy."])

    const timedOut = await runProgram(
      scope,
      {
        code: `try { await pcp.call("browser", "navigate") } catch (error) { return [error.code, "retryAfterMs" in error] }`,
      },
      {
        call: async () => ({
          ok: false,
          error: "navigate took longer than 10 s.",
          code: "timeout",
        }),
      },
    )
    expect(timedOut).toMatchObject({
      result: { kind: "done", returned: JSON.stringify(["timeout", false]) },
    })
  })

  it("prints a call's note about an old argument name once, beside the value", async () => {
    await connect()
    const run = await runProgram(
      scope,
      {
        code: `await pcp.call("mail", "search_emails", { hasAttachment: true }); return (await pcp.call("mail", "search_emails", { hasAttachment: true })).total`,
      },
      {
        call: async () => ({
          ok: true,
          value: { total: 2 },
          notes: [
            "hasAttachment was renamed to has_attachment; use has_attachment.",
          ],
        }),
      },
    )

    expect(run).toMatchObject({
      result: {
        kind: "done",
        returned: "2",
        output:
          "[PCP] mail/search_emails: hasAttachment was renamed to has_attachment; use has_attachment.\n",
      },
    })
  })

  it("throws a tool's own error with no code", async () => {
    await connect()
    const run = await runProgram(
      scope,
      {
        code: `try { await pcp.call("a", "b") } catch (error) { return [error.code ?? null, error.retryAfterMs ?? null] }`,
      },
      { call: async () => ({ ok: false, error: "No." }) },
    )

    expect(run).toMatchObject({
      result: { kind: "done", returned: JSON.stringify([null, null]) },
    })
  })
})

describe("a run that outlives its call", () => {
  it("answers still running with its calls, goes on, and check_run gives the outcome", async () => {
    // Long enough for a busy machine to start the program and reach its second
    // call before the answer, and that call outlasts the answer whenever it
    // starts.
    await connect(true, { runTiming: { answerMs: 2_000, waitMs: 5_000 } })
    slowMs = 2_500

    const first = await run(`
      await pcp.call("postcards", "archive")
      await pcp.call("postcards", "slow_send", { to: "Grace" })
      console.log("done")
      return 42
    `)
    const id = runIdOf(first.text)

    expect(first.isError).toBe(false)
    expect(first.text).toContain(`Run ${id} is still running`)
    expect(first.text).toContain("- postcards/archive: ok")
    expect(first.text).toContain("- postcards/slow_send: under way")
    expect(first.text).toContain(MAY_HAVE_TAKEN_EFFECT)
    expect(first.text).toContain(
      `Call check_run with this id (${id}) for how it ends; don't start it again.`,
    )

    const checked = await client.callTool(entryCall("check_run", { id }))
    const text = JSON.stringify(checked.content)
    expect(checked.isError).not.toBe(true)
    expect(text).toContain(`Run ${id}: finished`)
    expect(text).toContain("It printed:\\ndone")
    expect(text).toContain("It returned:\\n42")
    expect(text).toContain("- postcards/slow_send: ok")
    expect(ran.map((call) => call.tool)).toEqual(["archive", "slow_send"])

    // Kept as a result of the token's own, encrypted.
    const row = keptRow(
      (await db().toolResult.findMany()).find(
        (kept) => resultName(ctx, kept) === `${id}.txt`,
      )!,
    )
    expect(row).toMatchObject({
      tokenId: scope.tokenId,
      toolName: "run_code",
      plainName: null,
    })
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(
      "It returned",
    )
    // The log has the calls, by name, and never the outcome.
    expect(JSON.stringify(logLines())).not.toContain("It returned")
  })

  it("goes on when its client is gone before it ends", async () => {
    await connect()
    const result = await runCode(
      scope,
      { code: `return await pcp.call("postcards", "archive")` },
      {
        signal: AbortSignal.abort(),
        call: async () => {
          await sleep(200)
          return { ok: true, value: "archived" }
        },
      },
    )
    const id = runIdOf(JSON.stringify(result.content))
    expect(JSON.stringify(result.content)).toContain("is still running")

    const checked = await checkRun(scope, id, { waitMs: 5_000 })
    expect(JSON.stringify(checked.content)).toContain(
      'It returned:\\n\\"archived\\"',
    )
  })

  it("sends progress while it holds the call, when the client asks for it", async () => {
    await connect(true, { runTiming: { answerMs: 2_000, progressMs: 100 } })
    slowMs = 600
    const seen: Array<{ progress: number; message?: string }> = []

    await client.callTool(
      {
        name: "run_destructive",
        arguments: { code: `await pcp.call("postcards", "slow_send")` },
      },
      { onprogress: (progress) => seen.push(progress) },
    )

    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen[0]!.message).toMatch(/^run_[0-9a-f]{16} is still running/)
  })

  it("is unknown to every other token, and so is an id PCP never gave", async () => {
    await connect(true, { runTiming: { answerMs: 100, waitMs: 5_000 } })
    slowMs = 300
    const id = runIdOf(
      (await run(`await pcp.call("postcards", "slow_send")`)).text,
    )

    const { token } = await createApiToken(ctx, {
      name: "Phone",
      allowAllServers: true,
      runCode: true,
    })
    const other = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }

    for (const [who, asked] of [
      [other, id],
      [scope, "run_0000000000000000"],
    ] as const) {
      const result = await checkRun(who, asked, { waitMs: 0 })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain(
        "PCP knows no run by that id for this token",
      )
    }

    // The token's own still finds it.
    expect(
      JSON.stringify((await checkRun(scope, id, { waitMs: 5_000 })).content),
    ).toContain("finished")
  })
})

describe("a program's tier", () => {
  it("lets run_read call Read tools only, and refuses the rest as an error the program catches, before asking", async () => {
    await connect()
    const result = await run(
      `await pcp.call("postcards", "list_cards")
      let refused = null
      try {
        await pcp.call("postcards", "archive")
      } catch (error) {
        refused = error.message
      }
      return refused`,
      {},
      "run_read",
    )

    expect(result.isError).toBe(false)
    expect(result.text).toContain("postcards/archive is a Destructive tool")
    expect(result.text).toContain("run the program with run_destructive")
    expect(ran.map((call) => call.tool)).toEqual(["list_cards"])
    expect(await db().permissionRequest.count()).toBe(0)
    // Its calls are logged under the entry it came through.
    expect(logLines().map((line) => line.tool)).toContain("run_read")
  })

  it("is a run of its own per tier: the same program through another entry runs again", async () => {
    await connect()
    const program = `return await pcp.call("postcards", "list_cards")`

    expect((await run(program, {}, "run_read")).text).toContain("finished")
    const again = await run(program, {}, "run_destructive")
    expect(again.text).not.toContain("PCP did not start it again")
    expect(ran).toHaveLength(2)
  })

  it("advertises each entry's tier in its annotations", async () => {
    await connect()
    const { tools } = await listEveryTool(client)
    const hints = (name: string) =>
      tools.find((tool) => tool.name === name)?.annotations

    expect(hints("run_read")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    })
    expect(hints("run_write")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    })
    expect(hints("run_destructive")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    })
    expect(tools.map((tool) => tool.name)).not.toContain("run_code")
  })
})

describe("the same program again", () => {
  it("is answered with the run that just ended, unless rerun is true", async () => {
    await connect()
    // Its call is one the owner keeps out of the duplicate guard, which
    // would otherwise hold back each run's archive after the first.
    await setDuplicateCallWindow(
      ctx,
      (
        await db().mcpServer.findFirstOrThrow({
          where: serverSlugWhere(ctx, "postcards"),
        })
      ).id,
      "archive",
      "exempt",
    )
    const program = `return await pcp.call("postcards", "archive")`

    const first = await run(program)
    const id = runIdOf(first.text)
    expect(first.text).toContain("finished")

    const again = await run(program)
    expect(again.isError).toBe(false)
    expect(again.text).toContain(`ago as ${id}, and finished`)
    expect(again.text).toContain("PCP did not start it again")
    expect(again.text).toContain("- postcards/archive: ok")
    expect(again.text).toContain("pass rerun: true")
    expect(ran).toHaveLength(1)

    // Another program is another run.
    expect((await run(`${program} `)).text).toContain("finished")
    expect(ran).toHaveLength(2)

    const rerun = await run(program, { rerun: true })
    expect(rerun.text).toContain("The program finished in")
    expect(runIdOf(rerun.text)).not.toBe(id)
    expect(ran).toHaveLength(3)

    const checked = await client.callTool(entryCall("check_run", { id }))
    expect(JSON.stringify(checked.content)).toContain(
      "The run's own answer carried its outcome",
    )
  })

  it("is answered with the run still going, which goes on once", async () => {
    await connect(true, { runTiming: { answerMs: 100, waitMs: 5_000 } })
    slowMs = 500
    const program = `await pcp.call("postcards", "slow_send"); return "sent"`

    const id = runIdOf((await run(program)).text)
    // The run answers after 100 ms; on a slow machine its program may not
    // have reached its call by then. Ask again once the call is under way.
    await vi.waitFor(() => expect(ran).toHaveLength(1), { timeout: 5_000 })
    const again = await run(program)

    expect(again.text).toContain(
      `This program is already running for this token as ${id}`,
    )
    expect(again.text).toContain("- postcards/slow_send: under way")
    expect(again.text).toContain(`Call check_run with ${id}`)

    expect(
      JSON.stringify(
        (await client.callTool(entryCall("check_run", { id }))).content,
      ),
    ).toContain('It returned:\\n\\"sent\\"')
    expect(ran.map((call) => call.tool)).toEqual(["slow_send"])
  })

  it("gets the call the owner allowed once, run again, from that run, and asks nothing new", async () => {
    await connect()
    const program = `return await pcp.call("postcards", "send_postcard", { to: "Grace" })`

    const first = await run(program)
    expect(first.text).toContain("stopped at postcards/send_postcard")
    expect(first.text).toContain(
      "If the owner allows it once, that one call runs right then: don't run the program again for it — on the owner's next message, whatever it says, call check_permission with the id below for its answer (an identical call within 15 minutes also gets that answer instead of a new ask). For the program to make the call itself, they choose Always allow or Allow for; once they have, run the program again.",
    )
    const request = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { publicUrl: PUBLIC_URL },
      executor,
    )
    expect(ran).toEqual([{ tool: "send_postcard", args: { to: "Grace" } }])

    const again = await run(program)
    expect(again.text).toContain("finished")
    expect(returned(again.text)).toBe("ran send_postcard")
    expect(ran).toHaveLength(1)
    expect(await db().permissionRequest.count()).toBe(1)

    // Once: the next run is not asked about it again unaware, but held
    // back by the duplicate guard with how the allowed run went (#115).
    const third = await run(program, { rerun: true })
    expect(third.text).toContain("Not run again: postcards/send_postcard")
    expect(third.text).toContain("The owner allowed it and it ran")
    expect(await db().permissionRequest.count()).toBe(1)
    expect(ran).toHaveLength(1)
  })

  it("asks about a call with a handle as call_tool asks about it, the handle as PCP wrote it or bare", async () => {
    await connect()
    const note = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "list_cards",
      text: "dear Grace",
      mediaType: "text/plain",
    })
    const written = {
      $result: note.id,
      type: "text/plain",
      length: 10,
      readableUntil: note.expiresAt.toISOString(),
    }

    expect(
      (
        await run(
          `await pcp.call("postcards", "send_postcard", { text: ${JSON.stringify(written)} })`,
        )
      ).text,
    ).toContain("stopped at")
    const request = await db().permissionRequest.findFirstOrThrow()

    const described = await client.callTool(
      entryCall("describe", { server: "postcards", tool: "send_postcard" }),
    )
    const handle = /"call_handle": "(ch_[a-z0-9_]+)"/.exec(
      (described.content as Array<{ text?: string }>)
        .map((part) => part.text ?? "")
        .join(""),
    )![1]!

    for (const text of [written, { $result: note.id }]) {
      const asked = await client.callTool({
        name: "execute_destructive",
        arguments: { call_handle: handle, arguments: { text } },
      })
      expect(JSON.stringify(asked.content)).toContain(request.id)
    }
    expect(await db().permissionRequest.count()).toBe(1)
  })

  it("runs again after it stopped for the owner, as that answer says to", async () => {
    await connect()
    const program = `await pcp.call("postcards", "send_postcard", { to: "Grace" })`

    expect((await run(program)).text).toContain("stopped at")
    expect((await run(program)).text).toContain("stopped at")
  })
})

describe("the same call again (#115)", () => {
  beforeEach(async () => {
    await connect()
  })

  async function callTool(
    tool: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    const result = await client.callTool({
      name: "execute_destructive",
      arguments: {
        ...(await withCallHandle(client, {
          server: "postcards",
          tool,
          arguments: args,
        })),
        ...extra,
      },
    })
    const text = (result.content as Array<{ type: string; text?: string }>)
      .map((part) => part.text ?? "")
      .join("")

    return {
      isError: result.isError === true,
      text,
      code: (result._meta?.["gg.pcp/error"] as { code?: string } | undefined)
        ?.code,
    }
  }

  const postcards = async () =>
    (
      await db().mcpServer.findFirstOrThrow({
        where: serverSlugWhere(ctx, "postcards"),
      })
    ).id

  it("answers a Write call made again with how the first went, and runs it once", async () => {
    const first = await callTool("archive", { id: 7 })
    expect(first.isError).toBe(false)
    expect(ran).toHaveLength(1)

    const again = await callTool("archive", { id: 7 })
    expect(again.isError).toBe(true)
    expect(again.code).toBe("duplicate_call")
    expect(again.text).toContain(
      "Not run again: postcards/archive was called with these same arguments",
    )
    expect(again.text).toContain("It succeeded")
    expect(again.text).toContain("rerun: true and a reason")
    expect(ran).toHaveLength(1)

    // A short answer comes back with it, and no result is kept for it.
    expect(again.text).toContain("It answered:\nran archive")
    expect(await db().toolResult.count()).toBe(0)

    // Only a keyed hash of the arguments is kept.
    const [row] = await db().callRecord.findMany()
    // The tool, as a keyed hash too (#96).
    expect(row).toMatchObject({
      toolName: recordedTool(ctx.dek, row!.serverId, "archive"),
      status: "succeeded",
    })
    expect(row!.argsHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("makes it again with rerun and a reason, and logs only that it was a rerun", async () => {
    await callTool("archive", { id: 7 })

    const refused = await callTool("archive", { id: 7 }, { rerun: true })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("reason")

    const again = await callTool(
      "archive",
      { id: 7 },
      { rerun: true, reason: "The first archive went to the wrong box." },
    )
    expect(again.isError).toBe(false)
    expect(ran).toHaveLength(2)

    const line = logLines().at(-1)!
    expect(line).toMatchObject({ upstreamTool: "archive", rerun: true })
    expect(JSON.stringify(line)).not.toContain("wrong box")
  })

  it("runs the same tool with other arguments, with no note once the first one answered", async () => {
    await callTool("archive", { id: 7 })

    const other = await callTool("archive", { id: 8 })
    expect(other.isError).toBe(false)
    expect(other.text).not.toContain("with other arguments")
    expect(ran).toHaveLength(2)
  })

  it("leaves Read tools and the tools the owner exempted alone", async () => {
    await callTool("list_cards")
    expect((await callTool("list_cards")).isError).toBe(false)

    await setDuplicateCallWindow(ctx, await postcards(), "archive", "exempt")
    await callTool("archive", { id: 7 })
    expect((await callTool("archive", { id: 7 })).isError).toBe(false)
    expect(ran).toHaveLength(4)
    expect(await db().callRecord.count()).toBe(0)
  })

  it("says whether a call that failed may have happened", async () => {
    await callTool("broken")
    const broken = await callTool("broken")
    expect(broken.code).toBe("duplicate_call")
    expect(broken.text).toContain(
      "the tool answered with an error, so most likely nothing happened",
    )

    await expect(callTool("flaky")).resolves.toMatchObject({ isError: true })
    const flaky = await callTool("flaky")
    expect(flaky.code).toBe("duplicate_call")
    expect(flaky.text).toContain("It failed on its way")
    expect(flaky.text).toContain("may have gone through")
  })

  it("answers with the owner's request while it waits, once the tool no longer asks", async () => {
    const asked = await callTool("send_postcard", { to: "Ada" })
    expect(asked.text).toContain("Not done yet")
    const request = await db().permissionRequest.findFirstOrThrow()

    // Asked again, the request it already has (the permission flow's own).
    expect((await callTool("send_postcard", { to: "Ada" })).text).toContain(
      "Not done yet",
    )
    expect(await db().permissionRequest.count()).toBe(1)

    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      await postcards(),
      "send_postcard",
      "allowed",
    )
    // A new connection reads the levels anew, as a new request would.
    await client.close()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      executor,
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    const again = await callTool("send_postcard", { to: "Ada" })
    expect(again.code).toBe("duplicate_call")
    expect(again.text).toContain(
      `waiting for their answer: call check_permission with id "${request.id}"`,
    )
    expect(ran).toHaveLength(0)
  })

  it("holds back the third call once the owner's allow-once answer was used", async () => {
    const asked = await callTool("send_postcard", { to: "Grace" })
    expect(asked.text).toContain("Not done yet")
    const request = await db().permissionRequest.findFirstOrThrow()
    await decidePermission(
      ctx,
      request.id,
      "allow_once",
      { publicUrl: PUBLIC_URL },
      executor,
    )
    expect(ran).toHaveLength(1)

    // The second is answered with that run, by the permission flow.
    const second = await callTool("send_postcard", { to: "Grace" })
    expect(second.text).toContain("it already ran")
    expect(ran).toHaveLength(1)

    // The third neither runs nor asks the owner again unaware.
    const third = await callTool("send_postcard", { to: "Grace" })
    expect(third.code).toBe("duplicate_call")
    expect(third.text).toContain("The owner allowed it and it ran")
    expect(await db().permissionRequest.count()).toBe(1)
    expect(ran).toHaveLength(1)
  })

  it("holds back a program's pcp.call made again, as an error it may catch", async () => {
    await callTool("archive", { id: 7 })

    const { text } = await run(`
      try {
        await pcp.call("postcards", "archive", { id: 7 })
      } catch (error) {
        return error.code
      }
    `)
    expect(returned(text)).toBe("duplicate_call")
    expect(ran).toHaveLength(1)

    const rerun = await run(
      `return await pcp.call("postcards", "archive", { id: 7 }, { rerun: true, reason: "again" })`,
    )
    expect(returned(rerun.text)).toBe("ran archive")
    expect(ran).toHaveLength(2)

    const unreasoned = await run(
      `return await pcp.call("postcards", "archive", { id: 7 }, { rerun: true })`,
    )
    expect(unreasoned.text).toContain("pcp.call's rerun needs a reason")
  })
})

describe("waits", () => {
  beforeEach(async () => {
    await connect()
  })

  const quick: Parameters<typeof runProgram>[2]["call"] = async () => ({
    ok: true,
    value: "done",
  })

  async function program(
    code: string,
    options: Partial<Parameters<typeof runProgram>[2]> = {},
  ) {
    return runProgram(scope, { code }, { call: quick, ...options })
  }

  it("sleeps on PCP's clock, which counts against the run's wall clock", async () => {
    const run = await program(
      `const at = Date.now(); await pcp.sleep(150); return Date.now() - at`,
    )

    expect(run).toMatchObject({ state: "finished" })
    if ("busy" in run) throw new Error("busy")
    expect(
      Number(run.result.kind === "done" && run.result.returned),
    ).toBeGreaterThanOrEqual(140)
    expect(run.took).toBeGreaterThanOrEqual(140)
  })

  it("refuses a sleep past its cap, or past what is left of the run, as an error the program catches", async () => {
    const run = await program(
      `const said = []
       for (const ms of [${MAX_SLEEP_MS + 1}, 5000, -1]) {
         try { await pcp.sleep(ms) } catch (error) { said.push(error.message) }
       }
       try { await pcp.sleep("1s") } catch (error) { said.push(error.name) }
       return said`,
      { timeoutMs: 2000 },
    )

    if ("busy" in run || run.result.kind !== "done") throw new Error("failed")
    const said = JSON.parse(run.result.returned!) as string[]
    expect(said[0]).toMatch(/waits 60 seconds at most at once/)
    expect(said[1]).toMatch(/The run has \d+(\.\d+)? ?s(econds)? left/)
    expect(said[2]).toMatch(/number of milliseconds/)
    expect(said[3]).toBe("TypeError")
  })

  it("ends a sleep with the run when its request goes away", async () => {
    const signal = AbortSignal.timeout(100)
    const at = Date.now()
    const run = await program(`await pcp.sleep(30000); return 1`, { signal })

    expect(run).toMatchObject({ state: "failed", reason: "gone" })
    expect(Date.now() - at).toBeLessThan(5000)
  })

  it("counts every wait against the run's waits", async () => {
    const run = await program(
      `let n = 0
       try { for (;;) { await pcp.sleep(0); n++ } } catch (error) { return [n, error.message] }`,
    )

    if ("busy" in run || run.result.kind !== "done") throw new Error("failed")
    const [count, message] = JSON.parse(run.result.returned!) as [
      number,
      string,
    ]
    expect(count).toBe(MAX_WAITS_PER_RUN)
    expect(message).toMatch(/waits at most/)
  })

  it("answers withTimeout with the function's value when it is in time", async () => {
    const at = Date.now()
    const run = await program(
      `return await pcp.withTimeout(20000, () => pcp.call("a", "b"))`,
    )

    expect(run).toMatchObject({
      state: "finished",
      result: { returned: JSON.stringify("done") },
    })
    // The timer was cancelled, not waited for.
    expect(Date.now() - at).toBeLessThan(5000)
  })

  it("passes on the function's own error", async () => {
    const run = await program(
      `try { await pcp.withTimeout(5000, async () => { throw new RangeError("nope") }) } catch (error) { return [error.name, error.message] }`,
    )

    expect(run).toMatchObject({
      result: { returned: JSON.stringify(["RangeError", "nope"]) },
    })
  })

  it("rejects withTimeout past its time with a catchable timeout error, the call left to finish", async () => {
    let finished = false
    const slow: Parameters<typeof runProgram>[2]["call"] = async () => {
      await new Promise((resolve) => setTimeout(resolve, 400))
      finished = true
      return { ok: true, value: "late" }
    }
    const run = await program(
      `try {
         await pcp.withTimeout(50, () => pcp.call("a", "b"))
         return "no timeout"
       } catch (error) {
         return [error.name, error.code, error.message]
       }`,
      { call: slow },
    )

    if ("busy" in run || run.result.kind !== "done") throw new Error("failed")
    const [name, code, message] = JSON.parse(run.result.returned!) as string[]
    expect(name).toBe("TimeoutError")
    expect(code).toBe("timeout")
    expect(message).toMatch(/no result within 50 ms/)
    expect(message).toMatch(/may have gone through/)
    expect(finished).toBe(false)
  })
})

describe("a program's declared calls (#226)", () => {
  beforeEach(async () => {
    await connect()
  })

  const MAIL_PROGRAM = `
    await pcp.call("postcards", "send_postcard", { to: "Grace", text: "Hi" })
    await pcp.call("postcards", "send_postcard", { to: "Ada", text: "Hi" })
    await pcp.call("postcards", "archive", { all: true })
    return "done"
  `
  const MAIL_REQUIRES = [
    {
      server: "postcards",
      tool: "send_postcard",
      args: { text: "Hi" },
      times: 2,
    },
    { server: "postcards", tool: "archive" },
  ]

  /** The gateway built again for the same token, after its levels changed. */
  async function rebuild() {
    await client.close()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      executor,
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
  }

  async function postcardsId(): Promise<string> {
    return (await db().mcpServer.findFirstOrThrow({ select: { id: true } })).id
  }

  /** The owner's yes to the run's one request, as their page sends it. */
  async function allowRun(): Promise<string> {
    const request = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending" },
    })
    const answer = await decidePermission(ctx, request.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    const said = (answer.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("")

    expect(said).toContain("Call run_destructive again now with the same code")
    return request.id
  }

  it("runs at once, asking nothing, when every declared call is allowed already", async () => {
    const result = await run(
      `await pcp.call("postcards", "archive", { all: true }); return "ok"`,
      { requires: [{ server: "postcards", tool: "archive" }] },
    )

    expect(result.text).toContain("finished")
    expect(ran).toEqual([{ tool: "archive", args: { all: true } }])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("asks once for every declared call that would ask, before anything runs, with the link last", async () => {
    const result = await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })

    expect(result.isError).toBe(false)
    expect(result.text).toContain("Nothing of the program ran")
    expect(result.text).toContain("Not done yet")
    expect(result.text).toContain(
      'postcards/send_postcard (Destructive), up to 2 calls: text = "Hi"; any other arguments',
    )
    expect(result.text).toContain(
      "1 other tool the declaration names runs without asking",
    )
    expect(result.text.trimEnd()).toMatch(/\]\(\S+\/permissions\/[\w-]+\)$/)
    expect(ran).toEqual([])

    const requests = await db().permissionRequest.findMany()
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: "run", serverId: null })
    expect(openRequestTool(ctx, requests[0]!)).toBe("run_destructive")

    // The owner's page shows each call that asks in full, and flags it.
    const view = (await getPermissionView(ctx, requests[0]!.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.run).toEqual({
      entries: [
        {
          name: "postcards/send_postcard",
          serverName: "Postcards",
          tier: "destructive",
          times: 2,
          args: [{ name: "text", value: '"Hi"' }],
        },
      ],
      alreadyAllowed: 1,
      language: "javascript",
      minutes: RUN_APPROVAL_MS / 60_000,
    })
    expect(view.warning).toContain("Destructive: postcards/send_postcard")
    expect(view.decisions.map((decision) => decision.value)).toEqual([
      "allow_once",
      "decline",
    ])
    expect(view.full?.[0]?.text).toContain('"Ada"')

    // The run's own line in the log names the request it made.
    expect(
      logLines().find(
        (line) => line.tool === "run_destructive" && !line.upstreamTool,
      ),
    ).toMatchObject({ asked: true, request: requests[0]!.id })

    // Sent again before the owner answered: the same request, not a second.
    const again = await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    expect(again.text).toContain("Nothing of the program ran")
    expect(await db().permissionRequest.count()).toBe(1)
  })

  it("runs the whole program on the owner's one yes, once, and the next run asks again", async () => {
    await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    const id = await allowRun()

    // Nothing ran on the yes itself.
    expect(ran).toEqual([])

    const done = await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    expect(done.isError, done.text).toBe(false)
    expect(done.text).toContain("finished")
    expect(returned(done.text)).toBe("done")
    expect(done.text).toContain("- postcards/send_postcard: 2 of 2 made")
    expect(ran.map((call) => call.args.to ?? "archive")).toEqual([
      "Grace",
      "Ada",
      "archive",
    ])
    // Each call is a line of its own in the log, as ever.
    expect(
      logLines().filter((line) => line.upstreamTool === "send_postcard"),
    ).toHaveLength(2)

    // It set no level and covers no later run: the same run asks anew.
    const later = await run(MAIL_PROGRAM.replace('"done"', '"again"'), {
      requires: MAIL_REQUIRES,
    })
    expect(later.text).toContain("Nothing of the program ran")
    expect(ran).toHaveLength(3)
    expect(await db().permissionRequest.count({ where: { kind: "run" } })).toBe(
      2,
    )
    // No level was written: the token's levels are the ones connect set.
    expect(await db().apiTokenToolAccess.count()).toBe(8)

    // check_permission tells the assistant how to use it, not that it ran.
    const checked = await client.callTool({
      name: "execute_read",
      arguments: { tool: "check_permission", arguments: { id } },
    })
    const said = (checked.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("")
    expect(said).toContain("The owner allowed this run")
    expect(said).not.toContain("and it ran")
  })

  it("asks as usual for a call the declaration does not name, or past its count", async () => {
    await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    await allowRun()
    const program = `
      await pcp.call("postcards", "send_postcard", { to: "Grace", text: "Hi" })
      await pcp.call("postcards", "send_postcard", { to: "Ada", text: "Bye" })
    `
    // Its own declaration: a run answers only the yes for this very run.
    const own = await run(program, { requires: MAIL_REQUIRES })
    expect(own.text).toContain("Nothing of the program ran")

    const second = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending" },
    })
    await decidePermission(ctx, second.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    const result = await run(program, { requires: MAIL_REQUIRES })

    // "Bye" is not the declared text: that call asks the owner on its own.
    expect(result.text).toContain("stopped at postcards/send_postcard")
    expect(result.text).toContain("- postcards/send_postcard: 1 of 2 made")
    expect(ran.map((call) => call.args.text)).toEqual(["Hi"])
    const call = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "call" },
    })
    expect(openRequestTool(ctx, call)).toBe("send_postcard")

    // Past its count: the third declared call asks too.
    ran.length = 0
    const thrice = `
      for (const to of ["Lin", "Max", "Sam"]) {
        await pcp.call("postcards", "send_postcard", { to, text: "Hi" })
      }
    `
    await run(thrice, { requires: MAIL_REQUIRES })
    const third = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending" },
    })
    await decidePermission(ctx, third.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    const counted = await run(thrice, { requires: MAIL_REQUIRES })
    expect(counted.text).toContain("stopped at postcards/send_postcard")
    expect(ran.map((each) => each.args.to)).toEqual(["Lin", "Max"])
  })

  it("is answered only with the owner's yes: Not now runs nothing, and a standing answer is refused", async () => {
    await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    const request = await db().permissionRequest.findFirstOrThrow()

    for (const standing of ["always", "allow_for", "block"] as const) {
      const answer = await decidePermission(ctx, request.id, standing, {
        publicUrl: PUBLIC_URL,
        minutes: 60,
      })
      expect(answer.isError).toBe(true)
    }

    await decidePermission(ctx, request.id, "decline", {
      publicUrl: PUBLIC_URL,
    })
    const after = await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    expect(after.text).toContain("Nothing of the program ran")
    expect(ran).toEqual([])
    expect(
      await db().permissionRequest.count({ where: { status: "pending" } }),
    ).toBe(1)
  })

  it("is not taken by another program, another entry, or past its time", async () => {
    await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
    await allowRun()

    const other = await run(`${MAIL_PROGRAM}\n// changed`, {
      requires: MAIL_REQUIRES,
    })
    expect(other.text).toContain("Nothing of the program ran")
    const fewer = await run(MAIL_PROGRAM, {
      requires: [{ ...MAIL_REQUIRES[0]!, times: 1 }, MAIL_REQUIRES[1]!],
    })
    expect(fewer.text).toContain("Nothing of the program ran")
    expect(ran).toEqual([])

    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      vi.setSystemTime(Date.now() + RUN_APPROVAL_MS + 60_000)
      const late = await run(MAIL_PROGRAM, { requires: MAIL_REQUIRES })
      expect(late.text).toContain("Nothing of the program ran")
      expect(ran).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("refuses the run before anything runs or asks for a blocked tool, one above the tier, or an argument the tool lacks", async () => {
    const blocked = await run(MAIL_PROGRAM, {
      requires: [...MAIL_REQUIRES, { server: "postcards", tool: "burn_cards" }],
    })
    expect(blocked.isError).toBe(true)
    expect(blocked.text).toContain(
      "The owner has blocked postcards/burn_cards for this token.",
    )
    expect(blocked.text).toContain("nothing of the program ran")

    const above = await run(
      MAIL_PROGRAM,
      { requires: MAIL_REQUIRES },
      "run_write",
    )
    expect(above.isError).toBe(true)
    expect(above.text).toContain(
      "postcards/send_postcard is a Destructive tool, above this program's tier",
    )

    const unknown = await run(MAIL_PROGRAM, {
      requires: [{ server: "postcards", tool: "teleport" }],
    })
    expect(unknown.isError).toBe(true)

    expect(ran).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("refuses a declaration that fixes a handle, a secret or a placeholder, names a call twice, or goes past its bounds", async () => {
    for (const args of [
      { file: { $result: "abc" } },
      { text: { $secret: "github" } },
      { text: "[kept: 1234-abcd]" },
    ]) {
      const result = await run(MAIL_PROGRAM, {
        requires: [{ server: "postcards", tool: "send_postcard", args }],
      })
      expect(result.isError, JSON.stringify(args)).toBe(true)
      expect(result.text).toContain("Leave that argument out of args")
    }

    const twice = await run(MAIL_PROGRAM, {
      requires: [MAIL_REQUIRES[1]!, MAIL_REQUIRES[1]!],
    })
    expect(twice.text).toContain("declared twice")

    const many = await run(MAIL_PROGRAM, {
      requires: Array.from({ length: MAX_DECLARED_ENTRIES + 1 }, (_, i) => ({
        server: "postcards",
        tool: "send_postcard",
        args: { to: `n${i}` },
      })),
    })
    expect(many.isError).toBe(true)

    const calls = await run(MAIL_PROGRAM, {
      requires: [
        { ...MAIL_REQUIRES[0]!, times: MAX_DECLARED_CALLS },
        { server: "postcards", tool: "archive" },
      ],
    })
    expect(calls.text).toContain(
      `a declaration names ${MAX_DECLARED_CALLS} at most`,
    )
    expect(ran).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("still guards the run's calls against a repeat, and never covers kept values to put back", async () => {
    const kept = await keepResult(ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: "mint",
      text: "tok_8f3KdPq2ZxW91mLr",
      mediaType: "text/plain",
      passOnly: true,
    })
    const program = `
      const said = []
      await pcp.call("postcards", "send_postcard", { to: "Grace", text: "Hi" })
      try {
        await pcp.call("postcards", "send_postcard", { to: "Grace", text: "Hi" })
      } catch (error) { said.push(error.code) }
      await pcp.call("postcards", "send_postcard", { to: "Ada", text: "Hi [" + "kept: ${kept.id}]" })
      return said
    `
    const requires = [{ server: "postcards", tool: "send_postcard", times: 3 }]
    await run(program, { requires })
    await allowRun()
    const result = await run(program, { requires })

    // The repeat answered duplicate_call, as in any run (#115).
    expect(ran.map((call) => call.args.to)).toEqual(["Grace"])
    expect(result.text).toContain("stopped at postcards/send_postcard")
    const put = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "call" },
    })
    expect(put.restoreKept).toBe(true)
    expect(result.text).toContain("- postcards/send_postcard: 2 of 3 made")
  })

  describe("the owner's yes after a run that failed", () => {
    /** The tool asks, as a call the declaration is for does. */
    async function asks(...tools: string[]) {
      const serverId = await postcardsId()
      for (const tool of tools) {
        await writeToolAccess(ctx, scope.tokenId, serverId, tool, "ask")
      }
      await rebuild()
    }

    const requires = (tool: string) => [{ server: "postcards", tool }]
    const calls = (tool: string) => `await pcp.call("postcards", "${tool}", {})`
    const waiting = () =>
      db().permissionRequest.count({
        where: { kind: "run", reuseUntil: { not: null } },
      })

    it("holds for the same run, without a rerun, when its call was turned down, and is gone once it worked", async () => {
      await asks("broken")
      await run(calls("broken"), { requires: requires("broken") })
      const id = await allowRun()
      const { reuseUntil } = await db().permissionRequest.findUniqueOrThrow({
        where: { id },
      })

      const first = await run(calls("broken"), { requires: requires("broken") })
      expect(first.isError).toBe(true)
      expect(first.text).toContain("the owner's yes still holds")
      // No longer than it always did.
      expect(
        (await db().permissionRequest.findUniqueOrThrow({ where: { id } }))
          .reuseUntil,
      ).toEqual(reuseUntil)

      // Another program does not get it.
      const other = await run(`${calls("broken")} // other`, {
        requires: requires("broken"),
      })
      expect(other.text).toContain("Nothing of the program ran")
      expect(ran).toHaveLength(1)

      // The same run again: neither a repeated run nor a repeated call.
      brokenWorks = true
      const second = await run(calls("broken"), {
        requires: requires("broken"),
      })
      expect(second.text).toContain("finished")
      expect(second.text).not.toContain("still holds")
      expect(ran).toHaveLength(2)
      expect(await waiting()).toBe(0)

      const third = await run(calls("broken"), {
        requires: requires("broken"),
        rerun: true,
      })
      expect(third.text).toContain("Nothing of the program ran")
      expect(ran).toHaveLength(2)
    })

    it("holds when the program caught the error", async () => {
      await asks("broken")
      const program = `try { ${calls("broken")} } catch { return "caught" }`
      await run(program, { requires: requires("broken") })
      await allowRun()
      const result = await run(program, { requires: requires("broken") })
      expect(result.text).toContain("finished")
      expect(result.text).toContain("the owner's yes still holds")
    })

    it("is used up when a call may have gone through, or another one did", async () => {
      await asks("broken", "flaky")
      for (const [program, tool] of [
        [calls("flaky"), "flaky"],
        [`${calls("archive")}; ${calls("broken")}`, "broken"],
        // Left under way when the program failed.
        [
          `pcp.call("postcards", "slow_send", {}); ${calls("broken")}`,
          "broken",
        ],
      ] as const) {
        slowMs = 300
        await run(program, { requires: requires(tool) })
        await allowRun()
        const result = await run(program, { requires: requires(tool) })
        expect(result.isError, program).toBe(true)
        expect(result.text, program).not.toContain("still holds")
        expect(await waiting(), program).toBe(0)
      }
    })

    it("lets a call through that the owner allowed again after it ran, once", async () => {
      await asks("archive")
      const program = `
        ${calls("archive")}
        try { ${calls("archive")} } catch (error) { return error.code }
      `
      const twice = [{ server: "postcards", tool: "archive", times: 2 }]

      for (const count of [1, 2]) {
        await run(program, { requires: twice, rerun: true })
        await allowRun()
        // As the answer to the yes says it: the same code and requires.
        const result = await run(program, { requires: twice })
        expect(returned(result.text)).toBe("duplicate_call")
        expect(ran).toHaveLength(count)
      }
    })
  })

  it("decides a grouped tool's declared call by its fixed value, and one left free as a value PCP cannot read", async () => {
    const serverId = await postcardsId()
    await writeToolAccess(
      ctx,
      scope.tokenId,
      serverId,
      "send_postcard",
      "allowed",
    )
    await saveGrouping(ctx, serverId, "send_postcard", {
      argument: "/to",
      canonical: "return args.trim().toLowerCase()",
      label: "return args",
      calls: [],
      groups: [
        { name: "Strangers", values: [{ id: "bob" }] },
        { name: "Enemies", values: [{ id: "mallory" }] },
      ],
    })
    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    const id = (name: string) =>
      grouping.groups.find((group) => group.name === name)!.id
    await writeGroupLevel(ctx, scope.tokenId, id("Strangers"), "ask")
    await rebuild()

    const program = `
      await pcp.call("postcards", "send_postcard", { to: "Bob" })
      await pcp.call("postcards", "send_postcard", { to: "Ada" })
    `

    // A fixed value no group asks about: nothing to ask, it runs.
    const friend = await run(
      `await pcp.call("postcards", "send_postcard", { to: "Cy" })`,
      {
        requires: [
          { server: "postcards", tool: "send_postcard", args: { to: "Cy" } },
        ],
      },
    )
    expect(friend.text).toContain("finished")

    // A fixed value in a group that asks: asked, its group on the owner's
    // page only.
    const fixed = await run(program, {
      requires: [
        { server: "postcards", tool: "send_postcard", args: { to: "Bob" } },
        { server: "postcards", tool: "send_postcard", args: { to: "Ada" } },
      ],
    })
    expect(fixed.text).toContain("Nothing of the program ran")
    expect(fixed.text).not.toContain("Strangers")
    const fixedRequest = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run" },
    })
    const fixedView = (await getPermissionView(ctx, fixedRequest.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(fixedView.run?.entries.map((entry) => entry.args)).toEqual([
      [{ name: "to", value: '"Bob"' }],
    ])
    expect(fixedView.ownerOnly.join("\n")).toContain("Strangers")

    // Left free: the strictest group level (Ask) applies, and the owner's
    // yes covers whatever value comes.
    const free = await run(program, {
      requires: [{ server: "postcards", tool: "send_postcard", times: 2 }],
    })
    expect(free.text).toContain("Nothing of the program ran")
    expect(free.text).not.toContain("strictest level of its groups")
    const freeRequest = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending", id: { not: fixedRequest.id } },
    })
    const freeView = (await getPermissionView(ctx, freeRequest.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(freeView.ownerOnly.join("\n")).toContain(
      "which the declaration leaves free",
    )
    await decidePermission(ctx, freeRequest.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    ran.length = 0
    const covered = await run(program, {
      requires: [{ server: "postcards", tool: "send_postcard", times: 2 }],
    })
    expect(covered.text).toContain("finished")
    expect(ran.map((call) => call.args.to)).toEqual(["Bob", "Ada"])
    // Only the call that asked used the yes.
    expect(covered.text).toContain("- postcards/send_postcard: 1 of 2 made")

    // A group that blocks: a declaration that leaves the value free is
    // refused, since its calls may have any value.
    await writeGroupLevel(ctx, scope.tokenId, id("Enemies"), "blocked")
    await rebuild()
    const refused = await run(`${program}\n// with Enemies blocked`, {
      requires: [{ server: "postcards", tool: "send_postcard", times: 2 }],
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(
      "blocked postcards/send_postcard with such arguments",
    )
    expect(refused.text).not.toContain("Enemies")
  })

  it("decides a declared call grouped by several arguments by every value in each, and one left free as unreadable (#246)", async () => {
    const serverId = await postcardsId()
    await writeToolAccess(
      ctx,
      scope.tokenId,
      serverId,
      "send_postcard",
      "allowed",
    )
    await saveGrouping(ctx, serverId, "send_postcard", {
      argument: ["/to", "/cc"],
      canonical: "return args.trim().toLowerCase()",
      label: "return args",
      calls: [],
      groups: [{ name: "Strangers", values: [{ id: "bob" }] }],
    })
    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    await writeGroupLevel(ctx, scope.tokenId, grouping.groups[0]!.id, "ask")
    await rebuild()

    // Both fixed, no value in a group that asks: it runs.
    const friends = await run(
      `await pcp.call("postcards", "send_postcard", { to: "Ada", cc: ["Cy"] })`,
      {
        requires: [
          {
            server: "postcards",
            tool: "send_postcard",
            args: { to: "Ada", cc: ["Cy"] },
          },
        ],
      },
    )
    expect(friends.text).toContain("finished")

    // One value of the list in a group that asks: asked.
    const listed = await run(
      `await pcp.call("postcards", "send_postcard", { to: "Ada", cc: ["Cy", "Bob"] })`,
      {
        requires: [
          {
            server: "postcards",
            tool: "send_postcard",
            args: { to: "Ada", cc: ["Cy", "Bob"] },
          },
        ],
      },
    )
    expect(listed.text).toContain("Nothing of the program ran")
    const listedRequest = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending" },
    })
    const listedView = (await getPermissionView(ctx, listedRequest.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(listedView.ownerOnly.join("\n")).toContain("Strangers")

    // /to fixed but /cc left free: the run's calls may copy anyone, so the
    // strictest group level applies.
    const free = await run(
      `await pcp.call("postcards", "send_postcard", { to: "Ada", cc: ["Bob"] })`,
      {
        requires: [
          { server: "postcards", tool: "send_postcard", args: { to: "Ada" } },
        ],
      },
    )
    expect(free.text).toContain("Nothing of the program ran")
    const freeRequest = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "run", status: "pending", id: { not: listedRequest.id } },
    })
    const freeView = (await getPermissionView(ctx, freeRequest.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(freeView.ownerOnly.join("\n")).toContain(
      "depends on /to and /cc, which the declaration leaves free",
    )
  })
})
