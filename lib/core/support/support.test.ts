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
import { setHostJson } from "../host-settings"
import { TLS_CONFIG_KEY } from "../network/tls"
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
  knownEmails,
  listReports,
  readReport,
  sendReport,
  writeReport,
} from "./reports"
import { pageReportsUrl } from "./send"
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
let sendKeys: unknown[]
let status: number
let statusOf: (body: Record<string, unknown>) => number
let answer: unknown

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: secretId } = await createSecret(ctx, { name: "support", value: KEY }))
  got = []
  sendKeys = []
  status = 201
  statusOf = () => status
  answer = { id: "r", issue: 12, outcome: "new" }
  kaido = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      got.push({ path: req.url, auth: req.headers.authorization, body })
      sendKeys.push(req.headers["idempotency-key"])
      res
        .writeHead(statusOf(body), { "Content-Type": "application/json" })
        .end(JSON.stringify(answer))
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

/** The support page of an app on the fake, or another address on it. */
const toPage = (path = "/team/pcp") =>
  saveSupportConfig(ctx, {
    on: true,
    page: `${url}${path}`,
    directUrl: "",
    secretId: null,
    agent: "ask",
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
  it("is the public page's app, with no key, until the owner says otherwise", async () => {
    expect(await readSupportConfig(ctx)).toEqual({
      on: true,
      page: DEFAULT_SUPPORT_PAGE,
      direct: null,
      agent: "ask",
      reporter: null,
      email: null,
      shared: false,
    })
    expect(pageReportsUrl(DEFAULT_SUPPORT_PAGE)).toBe(
      `${new URL(DEFAULT_SUPPORT_PAGE).origin}/api/v1/apps/kaperkunde/pcp/reports`,
    )
  })

  it("is taken there by the owner where the page's address names no app", async () => {
    for (const path of ["", "/page", "/a/b/c", "/a/b%2Fc", "/a/.b"]) {
      expect(pageReportsUrl(`https://support.example.com${path}`)).toBeNull()
    }

    await toPage("/page")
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
          reporterTrusted: true,
        },
      },
    ])
    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /already answered/,
    )
    expect(got).toHaveLength(1)
  })

  it("goes without vouching to a Kaido that does not know that field, as the same report", async () => {
    await direct()
    statusOf = (body) => ("reporterTrusted" in body ? 400 : 201)
    const report = await write()

    expect(await sendReport(ctx, report.id, report.basis)).toMatchObject({
      status: "sent",
      issue: 12,
    })
    expect(got.map(({ body }) => "reporterTrusted" in body)).toEqual([
      true,
      false,
    ])
    expect(sendKeys[1]).toBe(sendKeys[0])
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

describe("a report sent without a key", () => {
  it("goes to the page's app exactly as shown, with no key and no id", async () => {
    await toPage()
    answer = { outcome: "received", issue: 4 }
    const report = await write()

    expect(await sendReport(ctx, report.id, report.basis)).toMatchObject({
      status: "sent",
      issue: 4,
      confirm: null,
    })
    expect(got).toEqual([
      {
        path: "/api/v1/apps/team/pcp/reports",
        auth: undefined,
        body: { text: report.outgoing },
      },
    ])
  })

  it("keeps the address for the next reports only where the owner said so, once it went", async () => {
    await toPage()
    const report = await write()
    const send = (id: string, basis: string, remember: boolean) =>
      sendReport(ctx, id, basis, "ada@example.org", remember)
    const kept = async () => (await readSupportConfig(ctx)).email

    status = 404
    await expect(send(report.id, report.basis, true)).rejects.toThrow(/404/)
    expect(await kept()).toBeNull()

    status = 201
    answer = { outcome: "received", issue: 4 }
    await send(report.id, report.basis, false)
    expect(await kept()).toBeNull()

    const before = await readSupportConfig(ctx)
    const next = await write("Another one.")
    await send(next.id, next.basis, true)
    expect(await readSupportConfig(ctx)).toEqual({
      ...before,
      email: "ada@example.org",
    })
  })

  it("offers the address given for HTTPS, and never fills it in or sends it", async () => {
    await toPage()
    expect(await knownEmails(ctx)).toEqual([])
    await setHostJson(TLS_CONFIG_KEY, {
      domain: "pcp.example.com",
      email: "ada@example.org",
      agreedAt: new Date().toISOString(),
    })
    expect(await knownEmails(ctx)).toEqual(["ada@example.org"])
    expect((await readSupportConfig(ctx)).email).toBeNull()

    answer = { outcome: "received", issue: 4 }
    const report = await write()
    await sendReport(ctx, report.id, report.basis)
    expect(got[0]!.body).toEqual({ text: report.outgoing })
  })

  it("says that a report joined one of before only at the same host", async () => {
    await toPage()
    answer = { outcome: "received", issue: 4 }
    const sent = async (text: string) => {
      const { id, basis } = await write(text)
      return sendReport(ctx, id, basis)
    }
    const host = new URL(url).host

    expect(await sent("First.")).toMatchObject({ host, joined: false })
    expect(await sent("Second.")).toMatchObject({ host, joined: true })

    url = url.replace("127.0.0.1", "localhost")
    await toPage()
    expect(await sent("Third.")).toMatchObject({ issue: 4, joined: false })

    // With a key, the other side says it itself.
    await direct()
    answer = { id: "r", issue: 30, outcome: "merged" }
    expect(await sent("Fourth.")).toMatchObject({ issue: 30, joined: true })
  })

  it("asks for an address where the page needs one, and refuses a broken one unsent", async () => {
    await toPage()
    status = 400
    answer = { status: 400, field: "email", detail: "<b>theirs</b>" }
    const report = await write()

    await expect(sendReport(ctx, report.id, report.basis)).rejects.toThrow(
      /needs an email address/,
    )
    await expect(
      sendReport(ctx, report.id, report.basis, "ada@"),
    ).rejects.toThrow(/whole email address/)
    expect(got).toHaveLength(1)
    expect((await readReport(ctx, report.id))!.status).toBe("waiting")
  })

  it("can be sent again until the mailed link was opened, as the same report", async () => {
    await toPage()
    answer = { outcome: "confirm_email", issue: null, mailed: true }
    const report = await write()
    const send = (email: string) =>
      sendReport(ctx, report.id, report.basis, email)

    expect(await send("ada@example.org")).toMatchObject({
      status: "sent",
      issue: null,
      confirm: { email: "ada@example.org", for: "arrives" },
    })

    // A failed second try leaves it as it was.
    status = 429
    await expect(send("ada@example.org")).rejects.toThrow(/429/)
    expect(await readReport(ctx, report.id)).toMatchObject({
      status: "sent",
      confirm: { for: "arrives" },
    })

    status = 201
    await send("grace@example.org")
    expect(sendKeys[0]).toBeTruthy()
    expect(sendKeys[1]).toBe(sendKeys[0])
    expect(sendKeys[2]).not.toBe(sendKeys[0])

    answer = { outcome: "received", issue: 5 }
    expect(await send("grace@example.org")).toMatchObject({
      issue: 5,
      confirm: null,
    })
    await expect(send("grace@example.org")).rejects.toThrow(/already answered/)
    expect(got).toHaveLength(4)
  })

  it("arrived where the link is only for answers", async () => {
    await toPage()
    answer = { outcome: "confirm_email", issue: 6, mailed: true }
    const report = await write()

    expect(
      await sendReport(ctx, report.id, report.basis, "ada@example.org"),
    ).toMatchObject({ issue: 6, confirm: { for: "updates" } })
    await expect(
      sendReport(ctx, report.id, report.basis, "ada@example.org"),
    ).rejects.toThrow(/already answered/)
  })

  it("stays waiting where the page does not say that it arrived", async () => {
    await toPage()
    const report = await write()

    for (const [code, said, message] of [
      [404, {}, /takes no reports from PCP/],
      [302, {}, /HTTP 302/],
      [200, { outcome: "received", issue: 1 }, /HTTP 200/],
      [201, "hello", /did not say/],
      [
        201,
        { outcome: "confirm_email", issue: null, mailed: false },
        /could not mail/,
      ],
    ] as const) {
      status = code
      answer = said
      await expect(
        sendReport(ctx, report.id, report.basis, "ada@example.org"),
      ).rejects.toThrow(message)
      expect((await readReport(ctx, report.id))!.status).toBe("waiting")
    }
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
    // Nobody read it, so nobody vouches for it.
    expect(got[0]!.body).not.toHaveProperty("reporterTrusted")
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
    expect(said(await report(from))).toContain("This report was sent")

    const other = await scope("Other")
    expect(said(await report(other))).toContain("Not sent yet")
    await discardReport(ctx, (await listReports(ctx))[0]!.id)
    expect(said(await report(other))).toContain("discarded and not sent")
    expect(got).toHaveLength(1)
  })

  it("says that a report waits for the mailed link, never that it arrived", async () => {
    await toPage()
    answer = { outcome: "confirm_email", issue: null, mailed: true }
    const from = await scope()
    await report(from)
    const [kept] = await listReports(ctx)
    await sendReport(ctx, kept!.id, kept!.basis, "ada@example.org")

    const now = said(await report(from))
    expect(now).toContain("once the owner opens the link")
    expect(now).not.toContain("ada@")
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
