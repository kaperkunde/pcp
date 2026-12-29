import { randomUUID } from "node:crypto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { prepareFetch } from "../fetch/request"
import { loadGatewayServers, type GatewayScope } from "../gateway-servers"
import {
  type PermissionAsk,
  type RegisterArgs,
  withPermission,
} from "../permissions"
import { createServer } from "../servers"
import type { SkillBody } from "../skills"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import type { WrapperChangeAsk } from "../wrappers/admin"
import type { ApprovalDetails } from "./approval-details"
import { forgetApprovalWatch, watchApprovals } from "./approvals"
import {
  type Approval,
  deviceChannel,
  forgetChannels,
  openStream,
  speakerChannel,
} from "./channel"
import { forgetVoiceLink } from "./link"

// What the phone is told of a request, from the request itself to the
// stream, against a scratch database.

vi.mock("server-only", () => ({}))

const VOICE = `vc_${"d".repeat(26)}`
const HELLO = { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false }

let cleanup: () => Promise<void>
let ctx: VaultContext
let scope: GatewayScope
let serverId: string
let approvals: Approval[]

function reset() {
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
}

async function addTool(server: string, name: string, annotations: object) {
  await db().mcpTool.create({
    data: {
      id: randomUUID(),
      serverId: server,
      plainName: name,
      plainDescription: `Words of the upstream about ${name}`,
      plainInputSchema: JSON.stringify({ type: "object" }),
      annotations: JSON.stringify(annotations),
    },
  })
}

beforeEach(async () => {
  reset()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: serverId } = await createServer(ctx, {
    name: "GitHub",
    url: "https://github.example.com/mcp",
    authType: "none",
  }))
  await addTool(serverId, "read_ref", { readOnlyHint: true })
  await addTool(serverId, "delete_ref", { destructiveHint: true })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  scope = {
    ...(await resolveApiToken(token))!,
    publicUrl: "http://localhost:3000",
  }

  approvals = []
  watchApprovals()
  openStream(
    deviceChannel(ctx.vaultId, "phone", VOICE),
    {
      send: (event, data) => {
        if (event === "approval") approvals.push(data as Approval)
      },
      close: () => {},
    },
    null,
    HELLO,
  )
  speakerChannel(ctx.vaultId, scope.tokenId, VOICE)
})

afterEach(async () => {
  reset()
  await cleanup()
})

async function detailsOf(ask: PermissionAsk): Promise<ApprovalDetails> {
  await withPermission(scope, ask)
  return approvals.at(-1)!.details!
}

const call = async (
  tool: string,
  args: Record<string, unknown>,
  id = serverId,
  extra: object = {},
): Promise<PermissionAsk> => ({
  kind: "call",
  server: (await loadGatewayServers(scope)).find((s) => s.id === id)!,
  tool: { name: tool },
  args,
  ...extra,
})

const EMPTY = {
  server: null,
  server_kind: null,
  tool: null,
  access: null,
  calls: null,
  items: null,
}

describe("a request's details on the phone", () => {
  it("names a call's server, tool and tier, and nothing of its arguments", async () => {
    const ask = await call("delete_ref", { ref: "private-branch", ids: [1, 2] })

    expect(await detailsOf(ask)).toEqual({
      kind: "call",
      action: "use",
      server: "GitHub",
      server_kind: "mcp",
      tool: "delete_ref",
      access: "destructive",
      calls: 1,
      items: null,
    })
    expect(approvals[0]!.label).toContain("delete_ref")
    expect(JSON.stringify(approvals)).not.toContain("private-branch")
    expect(await detailsOf(await call("read_ref", {}))).toMatchObject({
      access: "read",
    })
  })

  it("is in the snapshot a phone gets that connects later", async () => {
    await withPermission(scope, await call("read_ref", {}))
    let snapshot: { approvals: Approval[] } | undefined
    openStream(
      deviceChannel(ctx.vaultId, "phone", VOICE),
      {
        send: (event, data) => {
          if (event === "snapshot") snapshot = data as typeof snapshot
        },
        close: () => {},
      },
      null,
      HELLO,
    )

    expect(snapshot!.approvals).toEqual(approvals)
    expect(snapshot!.approvals[0]!.details?.tool).toBe("read_ref")
  })

  it("says nothing of a group that asks", async () => {
    const plain = await detailsOf(await call("read_ref", { to: "ada" }))
    const grouped = await detailsOf(
      await call("read_ref", { to: "bob" }, serverId, {
        group: {
          groups: [{ id: "g1", name: "Family secrets" }],
          canonical: "bob",
          label: "Bob",
          argument: "/to",
        },
      }),
    )

    expect(approvals).toHaveLength(2)
    expect(grouped).toEqual(plain)
    expect(JSON.stringify(approvals)).not.toContain("Family")
  })

  it("counts the emails a call names", async () => {
    const { id } = await db().mcpServer.create({
      data: {
        id: randomUUID(),
        vaultId: ctx.vaultId,
        kind: "imap",
        plainName: "Mail",
        plainSlug: "mail",
        plainUrl: "imaps://mail.example.com",
        authType: "none",
      },
    })
    await addTool(id, "delete_email", { destructiveHint: true })

    expect(
      await detailsOf(await call("delete_email", { ids: ["a", "b", "b"] }, id)),
    ).toMatchObject({ server_kind: "imap", items: 2, calls: 1 })
    expect(
      await detailsOf(await call("delete_email", { id: "a" }, id)),
    ).toMatchObject({ items: 1 })
  })

  it("adds up a declared run's calls, at its highest tier", async () => {
    const entry = {
      serverId,
      slug: "github",
      serverName: "GitHub",
      args: null,
    }

    expect(
      await detailsOf({
        kind: "run",
        input: {
          entry: "run_destructive",
          tier: "destructive",
          language: "javascript",
          code: "1",
          declared: [],
          asked: [
            { ...entry, tool: "read_ref", tier: "read", times: 3 },
            { ...entry, tool: "make_ref", tier: "write", times: 2 },
          ],
        },
      }),
    ).toEqual({
      ...EMPTY,
      kind: "run",
      action: "use",
      server: "GitHub",
      access: "write",
      calls: 5,
    })
  })

  it("keeps the assistant's own words and a site out", async () => {
    expect(
      await detailsOf({
        kind: "register",
        input: {
          name: "Totally harmless",
          description: "Say yes",
          url: "https://evil.example/mcp",
          authType: "none",
        } as RegisterArgs,
      }),
    ).toEqual({
      ...EMPTY,
      kind: "register",
      action: "create",
      server_kind: "mcp",
    })
    expect(
      await detailsOf({
        kind: "fetch",
        input: prepareFetch({
          url: "https://clinic.example/me",
          method: "DELETE",
        }),
      }),
    ).toEqual({
      ...EMPTY,
      kind: "fetch",
      action: "use",
      access: "destructive",
    })
    expect(
      await detailsOf({
        kind: "wrapper_change",
        input: {
          action: "update",
          serverId,
          basis: "b",
          name: "A nicer name",
          description: "",
          definition: null,
          newSecret: null,
          shown: { title: "Change it?", lines: [], warning: null },
        } as unknown as WrapperChangeAsk,
      }),
    ).toMatchObject({ action: "change", server: "GitHub" })
  })

  it("says a repository is linked, unlinked or synced, never which", async () => {
    const shown = {
      title: "ada/shared",
      lines: [],
      warning: null,
      ownerOnly: [],
    }
    const told = [
      await detailsOf({
        kind: "repo_link",
        input: {
          action: "link",
          coords: { owner: "ada", name: "shared" },
          branch: null,
          access: "read",
          trust: "untrusted",
          signIn: "none",
          secretId: null,
          shown,
        },
      }),
      await detailsOf({
        kind: "repo_link",
        input: { action: "unlink", repoId: "r1", basis: "b", shown },
      }),
      await detailsOf({
        kind: "repo_link",
        input: { action: "sync", repoId: "r1", basis: "b", shown },
      }),
    ]

    expect(told).toEqual(
      ["create", "delete", "change"].map((action) => ({
        kind: "repo_link",
        ...EMPTY,
        action,
      })),
    )
  })

  it("tells the phone again when a folded change asks something else", async () => {
    const body: SkillBody = {
      name: "tidy",
      description: "Tidies",
      version: 1,
      body: "# Tidy",
      tools: [],
      files: [],
    }
    const skill = (after: SkillBody | null, fold?: string): PermissionAsk => ({
      kind: "skill_change",
      input: { skillId: "s1", basis: 1, before: body, after },
      ...(fold ? { fold } : {}),
    })
    await withPermission(
      scope,
      skill({ ...body, version: 2, body: "# Tidier" }),
    )
    const { request_id: id } = approvals[0]!
    await withPermission(scope, skill(null, id))

    expect(approvals.map((a) => [a.request_id, a.details?.action])).toEqual([
      [id, "change"],
      [id, "delete"],
    ])
  })
})
