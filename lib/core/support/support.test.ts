import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import { runCleanup } from "../cleanup/run"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer, ownToolsOf } from "../gateway"
import type { GatewayScope } from "../gateway-servers"
import { listOwnerNotices } from "../owner-notices"
import { createSecret, deleteSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  DEFAULT_SUPPORT,
  readSupportConfig,
  saveSupportConfig,
  SETTING_SUPPORT,
} from "./config"
import {
  DEFAULT_SUPPORT_PAGE,
  SUPPORT_AGENT_PER_DAY,
  SUPPORT_ASSISTANT_PER_DAY,
  SUPPORT_KEEP_MS,
} from "./limits"
import {
  agentTrouble,
  carryReport,
  discardReport,
  editReport,
  listReports,
  readReport,
  sendReport,
  writeReport,
} from "./reports"
import { setSetting } from "../settings"

// Reports about PCP against a scratch database and a fake of Kaido's intake
// API: nothing leaves without the owner, and then exactly what they read.

const PUBLIC_URL = "http://localhost:3000"
const KEY = "kaido-test-key-0123456789"

let cleanup: () => Promise<void>
let ctx: VaultContext
let secretId: string
let kaido: Server
let url: string
let got: Array<{ path?: string; auth?: string; body: Record<string, unknown> }>
let status: number

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: secretId } = await createSecret(ctx, { name: "support", value: KEY }))
  got = []
  status = 201
  kaido = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      got.push({
        path: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      })
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: "r", issue: 12, outcome: "new" }))
    })
  })
  await new Promise<void>((done) => kaido.listen(0, "127.0.0.1", done))
  url = `http://127.0.0.1:${(kaido.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise((done) => kaido.close(done))
  await cleanup()
})

const direct = (agent = "ask") =>
  saveSupportConfig(ctx, {
    on: true,
    page: "",
    directUrl: url,
    secretId,
    agent,
  })

const write = (text = "The log page stays empty.") =>
  writeReport(ctx, { kind: "problem", text, publicUrl: PUBLIC_URL })

const trouble = (same = "a", details?: string, values: string[] = []) =>
  agentTrouble(ctx, {
    trouble: "tool_failed",
    facts: ["Kind of request: call."],
    same: [same],
    details,
    values,
    tokenId: "t",
    publicUrl: PUBLIC_URL,
  })

describe("where reports go", () => {
  it("is the public page, with no key and nothing sent by itself, until the owner says otherwise", async () => {
    expect(await readSupportConfig(ctx)).toEqual({
      on: true,
      page: DEFAULT_SUPPORT_PAGE,
      direct: null,
      agent: "ask",
      reporter: null,
    })

    const report = await write()

    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /support page/,
    )
    expect(got).toEqual([])
  })

  it("refuses half a connection, a bad address, and sending by itself without one", async () => {
    const base = { on: true, page: "", directUrl: "", secretId: null }

    for (const [input, message] of [
      [{ ...base, agent: "auto" }, /by themselves/],
      [{ ...base, agent: "ask", directUrl: url }, /both/],
      [{ ...base, agent: "ask", secretId }, /both/],
      [{ ...base, agent: "ask", page: "javascript:alert(1)" }, /http/],
      [{ ...base, agent: "ask", page: "https://a:b@x.example" }, /passwords/],
      [
        { ...base, agent: "ask", directUrl: url, secretId: "nope" },
        /your secrets/,
      ],
    ] as const) {
      await expect(saveSupportConfig(ctx, input)).rejects.toThrow(message)
    }
    expect(await readSupportConfig(ctx)).toEqual(DEFAULT_SUPPORT)
  })

  it("reads a setting it cannot read as off, and keeps a key in use from being deleted", async () => {
    await direct()
    await expect(deleteSecret(ctx, secretId)).rejects.toThrow(/Support/)

    await setSetting(ctx, SETTING_SUPPORT, "{}")
    expect((await readSupportConfig(ctx)).on).toBe(false)
  })

  it("switched off, takes no report from anyone and shows none in the bell", async () => {
    await trouble()
    expect(await supportLines()).toHaveLength(1)
    const waiting = (await listReports(ctx))[0]!

    await saveSupportConfig(ctx, {
      on: false,
      page: "",
      directUrl: url,
      secretId,
      agent: "auto",
    })

    await expect(write()).rejects.toThrow(/switched off/)
    expect(await trouble("b")).toBe("off")
    await expect(sendReport(ctx, waiting.id, waiting.basis)).rejects.toThrow(
      /switched off/,
    )
    await expect(carryReport(ctx, waiting.id)).rejects.toThrow(/switched off/)
    expect(await supportLines()).toEqual([])
    expect(got).toEqual([])
  })
})

async function supportLines() {
  return (await listOwnerNotices(ctx)).filter(({ kind }) => kind === "support")
}

describe("the owner's report", () => {
  it("sends exactly what was shown, once, with a random id and no address", async () => {
    await direct()
    const report = await write("It fails at https://nas.example.net for Ada.")

    expect(report.outgoing).toContain("It fails at [address] for [name].")
    const sent = await sendReport(ctx, report.id, report.basis)

    expect(sent).toMatchObject({ status: "sent", issue: 12 })
    expect(got).toEqual([
      {
        path: "/api/v1/reports",
        auth: `Bearer ${KEY}`,
        body: {
          reporter: expect.stringMatching(/^pcp-/),
          text: report.outgoing,
        },
      },
    ])
    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /already answered/,
    )
    expect(got).toHaveLength(1)
  })

  it("sends nothing when the text changed since it was shown", async () => {
    await direct()
    const report = await write()

    await editReport(ctx, report.id, {
      text: "Other words, from 10.0.0.8",
      publicUrl: PUBLIC_URL,
    })
    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /changed since/,
    )
    expect(got).toEqual([])

    const now = (await readReport(ctx, report.id))!
    expect(now).toMatchObject({
      status: "waiting",
      body: "Other words, from [address]",
    })
    await sendReport(ctx, report.id, now.basis)
    expect(got[0]!.body.text).toBe(now.outgoing)
  })

  it("stays waiting when it did not arrive, saying why", async () => {
    await direct()
    const report = await write()

    status = 403
    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /allow anonymous/,
    )
    expect((await readReport(ctx, report.id))!.status).toBe("waiting")
  })

  it("is sealed, and opens again when the owner writes a discarded one again", async () => {
    const report = await write()
    const row = await db().supportReport.findUniqueOrThrow({
      where: { id: report.id },
    })

    expect(Buffer.from(row.sealed).toString("latin1")).not.toContain("log page")
    await discardReport(ctx, report.id)
    expect(await write()).toMatchObject({ id: report.id, status: "waiting" })
    await carryReport(ctx, report.id)
    await expect(discardReport(ctx, report.id)).rejects.toThrow()
  })

  it("is forgotten by the cleanup after its time", async () => {
    await write()
    await runCleanup("owner", new Date(Date.now() + SUPPORT_KEEP_MS - 60_000))
    expect(await db().supportReport.count()).toBe(1)
    await runCleanup("owner", new Date(Date.now() + SUPPORT_KEEP_MS + 60_000))
    expect(await db().supportReport.count()).toBe(0)
  })
})

describe("the AI agent's trouble", () => {
  it("waits for the owner, once for the same trouble and a few a day", async () => {
    await direct()
    expect(await trouble("a", "It broke on Blue door.", ["Blue door"])).toBe(
      "noted",
    )
    expect(await trouble("a", "Again.")).toBe("known")

    for (let i = 1; i < SUPPORT_AGENT_PER_DAY; i++) {
      expect(await trouble(`more ${i}`)).toBe("noted")
    }
    expect(await trouble("one too many")).toBe("limit")

    expect(got).toEqual([])
    const first = (await listReports(ctx)).find(({ body }) =>
      body.includes("In the agent's words"),
    )!
    expect(first.body).toContain("It broke on [value].")
    expect((await supportLines())[0]!.title).toMatch(/^5 reports/)

    // Discarded, it is still the same trouble.
    await discardReport(ctx, first.id)
    expect(await trouble("a")).toBe("known")
  })

  it("goes by itself only where the owner turned that on, without the agent's words", async () => {
    await direct("auto")
    expect(await trouble("a", "Something the model wrote.")).toBe("noted")

    expect(got).toHaveLength(1)
    expect(got[0]!.body.text).toContain("Kind of request: call.")
    expect(got[0]!.body.text).not.toContain("model wrote")
    expect((await listReports(ctx))[0]).toMatchObject({
      status: "sent",
      auto: true,
      outgoing: got[0]!.body.text,
    })
  })

  it("is left for the owner when it could not go, and never throws", async () => {
    await direct("auto")
    status = 500
    expect(await trouble("a", "Something the model wrote.")).toBe("noted")

    const [report] = await listReports(ctx)
    expect(report).toMatchObject({ status: "waiting", auto: false })
    expect(report!.body).toContain("model wrote")
  })
})

describe("report_problem", () => {
  async function scope(name = "Claude"): Promise<GatewayScope> {
    const { token } = await createApiToken(ctx, { name, allowAllServers: true })
    return { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  }

  async function report(
    from: GatewayScope,
    text = "Search finds nothing.",
  ): Promise<CallToolResult> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const gateway = buildGatewayServer(from, [])
    await gateway.connect(serverSide)
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)

    try {
      return (await client.callTool({
        name: "execute_write",
        arguments: {
          tool: "report_problem",
          arguments: { kind: "problem", text },
        },
      })) as CallToolResult
    } finally {
      await client.close()
    }
  }

  const said = (result: CallToolResult) =>
    result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")

  it("hands the owner a link, sends nothing, and says what came of it when called again", async () => {
    await direct()
    const from = await scope()
    const asked = await report(from)
    const [kept] = await listReports(ctx)

    expect(said(asked)).toMatch(
      new RegExp(`\\]\\(${PUBLIC_URL}/support/${kept!.id}\\)$`),
    )
    expect(kept).toMatchObject({ source: "assistant", status: "waiting" })
    expect((await supportLines())[0]!.href).toBe(`/support/${kept!.id}`)
    expect(got).toEqual([])

    expect(said(await report(from))).toContain("Not sent yet")
    expect(await listReports(ctx)).toHaveLength(1)

    await sendReport(ctx, kept!.id, kept!.basis)
    expect(said(await report(from))).toContain("The owner sent this report")

    const other = await scope("Other")
    expect(said(await report(other))).toContain("Not sent yet")
    await discardReport(ctx, (await listReports(ctx))[0]!.id)
    expect(said(await report(other))).toContain("chose not to send it")
    expect(got).toHaveLength(1)
  })

  it("stops at a day's reports per token, and is refused while reporting is off", async () => {
    const from = await scope()

    for (let i = 0; i < SUPPORT_ASSISTANT_PER_DAY; i++) {
      await writeReport(ctx, {
        kind: "idea",
        text: `Idea ${i}`,
        publicUrl: PUBLIC_URL,
        tokenId: from.tokenId,
      })
    }

    expect((await report(from)).isError).toBe(true)
    await saveSupportConfig(ctx, {
      on: false,
      page: "",
      directUrl: "",
      secretId: null,
      agent: "ask",
    })
    expect(said(await report(await scope("Other")))).toContain("switched off")
    expect(
      ownToolsOf(buildGatewayServer(from, [])).map((t) => t.name),
    ).toContain("report_problem")
  })
})
