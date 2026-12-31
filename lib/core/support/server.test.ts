import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer, loadGatewayServers } from "../gateway"
import { decidePermission, getPermissionView } from "../permissions"
import { createSecret } from "../secrets"
import { deleteServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { describedHandle } from "../test-handles"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { saveSupportConfig } from "./config"
import { SUPPORT_ASSISTANT_SENDS_PER_DAY } from "./limits"
import { agentTrouble, editReport, readReport, writeReport } from "./reports"
import { ensureSupportServer } from "./server"

// PCP Support's tools through the gateway, against a fake of the support
// page: the owner's level decides, and what leaves is what was read, once.

const PUBLIC_URL = "https://alice.pcp.gg"
const EMAIL = "ada@example.org"

let cleanup: () => Promise<void>
let ctx: VaultContext
let page: Server
let address: string
let got: Array<Record<string, unknown>>
let status: number
let answer: unknown
let serverId: string
let mine: { id: string; token: string }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  got = []
  status = 201
  answer = { outcome: "received", issue: 12 }
  page = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      got.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      res.writeHead(status).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((done) => page.listen(0, "127.0.0.1", done))
  address = `http://127.0.0.1:${(page.address() as AddressInfo).port}/team/pcp`
  await configure()
  serverId = (await ensureSupportServer(ctx, { now: true }))!
  mine = await newToken("Claude")
})

afterEach(async () => {
  await new Promise((done) => page.close(done))
  await cleanup()
})

const configure = (
  over: Partial<Parameters<typeof saveSupportConfig>[1]> = {},
) =>
  saveSupportConfig(ctx, {
    on: true,
    page: address,
    directUrl: "",
    secretId: null,
    agent: "ask",
    ...over,
  })

const newToken = (name: string) =>
  createApiToken(ctx, { name, allowAllServers: true })

const write = (text = "The log page stays empty.", tokenId = mine.id) =>
  writeReport(ctx, { kind: "problem", text, tokenId, publicUrl: PUBLIC_URL })

async function connect(token: string) {
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

const ENTRY: Record<string, string> = {
  list_reports: "execute_read",
  read_report: "execute_read",
  send_report: "execute_write",
  discard_report: "execute_destructive",
}

async function call(
  tool: string,
  args: Record<string, unknown> = {},
  token = mine.token,
) {
  const client = await connect(token)
  return client.callTool({
    name: ENTRY[tool]!,
    arguments: {
      call_handle: await describedHandle(client, "pcp-support", tool),
      arguments: args,
    },
  })
}

const allow = async (...tools: string[]) => {
  for (const tool of tools) {
    await setToolAccess(ctx, mine.id, serverId, tool, "allowed")
  }
}
const text = (result: unknown) => JSON.stringify(result)
const said = (result: { content?: unknown }) =>
  (result.content as Array<{ text: string }>).map((one) => one.text).join("\n")
const statusOf = async (id: string) => (await readReport(ctx, id))!.status
const pendingId = async () =>
  (await db().permissionRequest.findFirstOrThrow({
    where: { status: "pending" },
    orderBy: { createdAt: "desc" },
  }))!.id

describe("asking the owner", () => {
  it("shows the whole text and where it goes, sends once on the yes, and says so after", async () => {
    await configure({ email: EMAIL })
    const report = await write("It fails at https://nas.example.net for Ada.")
    const args = { report: report.id, version: report.basis }

    const asked = await call("send_report", args)
    expect(asked.structuredContent).toMatchObject({ kind: "needs_owner" })
    expect(text(asked)).not.toContain("127.0.0.1")
    expect(got).toEqual([])

    const id = await pendingId()
    const view = (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!
    expect(view.full).toEqual([
      { label: "All that is sent", text: report.outgoing },
    ])
    expect(view.ownerOnly.join()).toContain("127.0.0.1")
    // The address itself is on no page, so no reviewer reads it.
    expect(text(view)).not.toContain(EMAIL)
    expect(view.warning).toBeNull()

    await decidePermission(ctx, id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(got).toEqual([{ text: report.outgoing, email: EMAIL }])
    expect(await readReport(ctx, report.id)).toMatchObject({
      status: "sent",
      issue: 12,
    })

    await allow("send_report")
    expect(text(await call("send_report", args))).toContain("Nothing was sent")
    expect(got).toHaveLength(1)
  })

  it("goes as read by the owner only where they allowed that call, not where a level did", async () => {
    const { id: secretId } = await createSecret(ctx, {
      name: "support",
      value: "kaido-test-key-0123456789",
    })
    await configure({ directUrl: new URL(address).origin, secretId })
    const send = async (words: string) => {
      const report = await write(words)
      return call("send_report", {
        report: report.id,
        version: report.basis,
      })
    }

    await send("One.")
    await decidePermission(ctx, await pendingId(), "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    await allow("send_report")
    await send("Two.")

    expect(got.map((body) => body.reporterTrusted)).toEqual([true, undefined])
  })

  it("does nothing on a no, or for a report the owner changed since", async () => {
    const report = await write()
    const args = { report: report.id, version: report.basis }
    await call("send_report", args)
    await decidePermission(ctx, await pendingId(), "decline", {
      publicUrl: PUBLIC_URL,
    })
    expect(await statusOf(report.id)).toBe("waiting")

    const other = await write("Search is slow.")
    await call("discard_report", {
      report: other.id,
      version: other.basis,
      reason: "It repeats number 12.",
    })
    await editReport(ctx, other.id, {
      text: "Search is very slow.",
      publicUrl: PUBLIC_URL,
    })
    const id = await pendingId()
    const view = (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!
    expect(view.warning).toMatch(/changed since/)
    expect(view.lines.join()).toContain("It repeats number 12.")
    await decidePermission(ctx, id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(await statusOf(other.id)).toBe("waiting")
    expect(got).toEqual([])
  })

  it("is refused where the owner blocked it", async () => {
    const report = await write()
    const client = await connect(mine.token)
    const handle = await describedHandle(client, "pcp-support", "send_report")
    await setToolAccess(ctx, mine.id, serverId, "send_report", "blocked")
    const refused = await (
      await connect(mine.token)
    ).callTool({
      name: "execute_write",
      arguments: {
        call_handle: handle,
        arguments: { report: report.id, version: report.basis },
      },
    })
    expect(refused.isError).toBe(true)
    expect(await statusOf(report.id)).toBe("waiting")
    expect(got).toEqual([])
  })
})

describe("allowed ahead", () => {
  beforeEach(() =>
    allow("list_reports", "read_report", "send_report", "discard_report"),
  )

  it("lists, reads and sends one, once however often it is asked at once", async () => {
    const report = await write("It fails at https://nas.example.net.")
    expect(text(await call("list_reports"))).toContain(
      `${report.id} (problem, waiting): It fails at [address]`,
    )
    const read = said(await call("read_report", { report: report.id }))
    expect(read).toContain(report.outgoing)
    expect(read).toContain(`version ${report.basis}`)

    const args = { report: report.id, version: report.basis }
    await Promise.all([1, 2, 3].map(() => call("send_report", args)))
    expect(got).toEqual([{ text: report.outgoing }])

    expect(text(await call("list_reports"))).toContain("No report waits")
    expect(text(await call("list_reports", { status: "all" }))).toContain(
      `${report.id} (problem, sent as number 12)`,
    )
  })

  it("discards exactly one, never one that was sent", async () => {
    const [first, second] = [await write("One."), await write("Two.")]
    const drop = (report: typeof first) =>
      call("discard_report", {
        report: report.id,
        version: report.basis,
        reason: "Filed already.",
      })
    expect(text(await drop(first))).toContain("Discarded")
    expect(await statusOf(first.id)).toBe("discarded")
    expect(await statusOf(second.id)).toBe("waiting")

    const args = { report: first.id, version: first.basis }
    expect((await call("send_report", args)).isError).toBe(true)
    expect(got).toEqual([])

    await call("send_report", { report: second.id, version: second.basis })
    expect((await drop(second)).isError).toBe(true)
    expect(await statusOf(second.id)).toBe("sent")
  })

  it("leaves a failed one waiting with the owner's page, and tries again when asked", async () => {
    const report = await write()
    const args = { report: report.id, version: report.basis }
    status = 400
    answer = { field: "email" }
    const failed = await call("send_report", args)
    expect(failed.isError).toBe(true)
    expect(text(failed)).toContain(`${PUBLIC_URL}/support/${report.id}`)
    expect(await statusOf(report.id)).toBe("waiting")

    status = 201
    answer = { outcome: "confirm_email", issue: null, mailed: true }
    await configure({ email: EMAIL })
    const sent = await call("send_report", args)
    expect(text(sent)).toContain("once the owner opens the link")
    expect(text(sent)).not.toContain(EMAIL)
    // Only the owner has the link mailed again.
    await call("send_report", args)
    expect(got).toHaveLength(2)
  })

  it("sends no more than a day's reports", async () => {
    const report = await write()
    await db().supportReport.createMany({
      data: Array.from({ length: SUPPORT_ASSISTANT_SENDS_PER_DAY }, (_, i) => ({
        id: `sent-${i}`,
        vaultId: ctx.vaultId,
        source: "assistant",
        tokenId: "another",
        status: "sent",
        contentKey: `sent-${i}`,
        sealed: new Uint8Array(),
      })),
    })
    const refused = await call("send_report", {
      report: report.id,
      version: report.basis,
    })
    expect(text(refused)).toContain("today")
    expect(await statusOf(report.id)).toBe("waiting")
    expect(got).toEqual([])
  })

  it("keeps other tokens' reports apart unless the owner shares them, and the owner's and agent's always", async () => {
    const other = await newToken("Other")
    const theirs = await write("Theirs.", other.id)
    const owners = await writeReport(ctx, {
      kind: "idea",
      text: "Mine.",
      publicUrl: PUBLIC_URL,
    })
    await agentTrouble(ctx, {
      trouble: "tool_failed",
      facts: [],
      same: ["a"],
      details: "Something private.",
      values: [],
      tokenId: mine.id,
      publicUrl: PUBLIC_URL,
    })
    const listed = async () =>
      said(await call("list_reports", { status: "all" }))

    expect(await listed()).toBe("There are no reports.")
    for (const report of [theirs, owners]) {
      expect(
        (
          await call("send_report", {
            report: report.id,
            version: report.basis,
          })
        ).isError,
      ).toBe(true)
    }

    await configure({ shared: true })
    expect(await listed()).toBe(
      `${theirs.id} (problem, waiting, another assistant's): Theirs.`,
    )
    expect((await call("read_report", { report: owners.id })).isError).toBe(
      true,
    )
    expect(got).toEqual([])
  })

  it("does nothing while reporting is off", async () => {
    const report = await write()
    await configure({ on: false })
    for (const [tool, args] of [
      ["list_reports", {}],
      ["send_report", { report: report.id, version: report.basis }],
    ] as const) {
      expect(text(await call(tool, args))).toContain("switched off")
    }
    expect(got).toEqual([])
  })
})

describe("the server", () => {
  it("is made with an assistant's first report, once, and stays while reporting is on", async () => {
    await expect(deleteServer(ctx, serverId)).rejects.toThrow(/stays while/)
    await configure({ on: false })
    await deleteServer(ctx, serverId)
    expect(await ensureSupportServer(ctx, { now: true })).toBeNull()

    await configure()
    expect(await ensureSupportServer(ctx)).toBeNull()
    await write()
    const [first, second] = await Promise.all([
      ensureSupportServer(ctx),
      ensureSupportServer(ctx),
    ])
    expect(first).toBeTruthy()
    expect(first).toBe(second)
  })

  it.each(["support report", "dismiss duplicate report", "send PCP report"])(
    "is found by %j",
    async (query) => {
      const found = await (
        await connect(mine.token)
      ).callTool({ name: "search", arguments: { query } })
      expect(text(found)).toContain("send_report")
      expect(text(found)).toContain("discard_report")
    },
  )
})
