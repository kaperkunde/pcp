import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import { decidePermission, getPermissionView } from "../permissions"
import { createSecret } from "../secrets"
import { createSkill, saveSkillByOwner } from "../skills"
import { scratchDatabase } from "../test-db"
import { entryCall } from "../test-handles"
import { setupVault } from "../vault"

import { startFakeGitHub, type FakeGitHub } from "./fake-github"
import { confirmShare, shareReview } from "./share-review"
import {
  createRepo,
  listRepoItems,
  listRepos,
  setItemSync,
  updateRepo,
} from "./store"

// An assistant proposing that a repository is linked, unlinked or synced:
// a request that does nothing until the owner agrees, and then only that.

vi.mock("../request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

const PUBLIC = { publicUrl: "http://localhost:3000" }
const PAT = "github_pat_TESTTOKEN_123456"

let cleanup: () => Promise<void>
let fake: FakeGitHub
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  fake = await startFakeGitHub()
  process.env.PCP_GITHUB_API_URL = fake.url
  fake.tokens.set(PAT, { push: true })
  fake.addRepo("ada", "shared", {
    private: false,
    files: { "README.md": "Shared things." },
  })
})

afterEach(async () => {
  delete process.env.PCP_GITHUB_API_URL
  await fake.close()
  await cleanup()
})

async function connect({ manageEndpoints = true } = {}) {
  const { id, token } = await createApiToken(ctx, {
    name: "Helper",
    allowAllServers: true,
    manageEndpoints,
  })
  const scope: GatewayScope = {
    ...(await resolveApiToken(token))!,
    ...PUBLIC,
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)

  return {
    tokenId: id,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool(
        entryCall(name, {
          ...(name === "list_repositories"
            ? {}
            : { repository: "ada/shared", reason: "To share the notes." }),
          ...args,
        }),
      )
      return {
        isError: result.isError === true,
        text: (result.content as Array<{ text?: string }>)
          .map((part) => part.text ?? "")
          .join(""),
      }
    },
  }
}

const gitHubSecret = () => createSecret(ctx, { name: "GitHub", value: PAT })

const waiting = async () =>
  (
    await db().permissionRequest.findFirstOrThrow({
      where: { kind: "repo_link", status: "pending" },
    })
  ).id

const answer = async (id: string) => {
  const done = await decidePermission(ctx, id, "allow_once", PUBLIC)
  return {
    isError: done.isError === true,
    text: (done.content as Array<{ text: string }>)[0]!.text,
  }
}

/** ada/shared linked read and write, with the skill "notes" pushed to it. */
async function linkedNotes() {
  const { id: repoId } = await createRepo(ctx, {
    owner: "ada",
    name: "shared",
    trust: "untrusted",
    access: "write",
    secretId: (await gitHubSecret()).id,
  })
  const { id: skillId } = await createSkill(ctx, {
    name: "notes",
    description: "Take notes.",
    body: "Write it down.",
    tools: [],
  })
  const item = { kind: "skill" as const, id: skillId }
  const review = await shareReview(ctx, repoId, item, PUBLIC)
  await confirmShare(ctx, repoId, item, {
    basis: review.basis,
    acknowledged: [],
    ...PUBLIC,
  })
  const [linked] = await listRepoItems(ctx, repoId)
  await setItemSync(ctx, linked!.id, {
    frequency: "off",
    bidirectional: true,
  })

  return { repoId, skillId }
}

describe("an assistant proposing a repository", () => {
  it("is for a token that may manage endpoints only, also when the owner answers", async () => {
    const without = await connect({ manageEndpoints: false })
    expect((await without.call("link_repository")).isError).toBe(true)
    expect((await without.call("list_repositories")).isError).toBe(true)
    expect(await db().permissionRequest.count()).toBe(0)

    const { call, tokenId } = await connect()
    await call("link_repository")
    await db().apiToken.update({
      where: { id: tokenId },
      data: { manageEndpoints: false },
    })
    expect((await answer(await waiting())).text).toMatch(
      /may no longer manage endpoints/,
    )
    expect(await listRepos(ctx)).toEqual([])
  })

  it("links a public one read only and untrusted, once the owner agrees", async () => {
    const { call } = await connect()

    const told = await call("link_repository")

    expect(told.isError).toBe(false)
    expect(told.text).toContain(`${PUBLIC.publicUrl}/permissions/`)
    expect(await listRepos(ctx)).toEqual([])
    const id = await waiting()
    const view = (await getPermissionView(ctx, id, PUBLIC))!
    expect(view.title).toBe("Link the repository ada/shared?")
    expect(view.tool).toBe("link_repository")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Repository: github.com/ada/shared, branch main",
        "Access: read only. PCP never pushes to it",
        "Trust: untrusted. Every change there waits for you",
        "Signs in with: nothing, so it has to be public",
        "The assistant says: To share the notes.",
      ]),
    )
    expect(view.decisions.map((decision) => decision.label)).toEqual([
      "Link it",
      "Not now",
    ])

    expect(await answer(id)).toMatchObject({ isError: false })
    expect(await listRepos(ctx)).toMatchObject([
      { owner: "ada", name: "shared", access: "read", trust: "untrusted" },
    ])

    const again = await call("link_repository", { reason: "Once more." })
    expect(again.isError).toBe(true)
    expect(again.text).toMatch(/linked already/)
  })

  it("names the secret it signs in with, and sends it only after the yes", async () => {
    await gitHubSecret()
    const { call } = await connect()
    const before = fake.requests.length

    const told = await call("link_repository", {
      access: "write",
      trust: "trusted",
      sign_in: "secret",
      secret: "GitHub",
    })

    expect(told.isError).toBe(false)
    expect(fake.requests.length).toBe(before)
    const id = await waiting()
    const view = (await getPermissionView(ctx, id, PUBLIC))!
    expect(view.lines).toContain(
      'Signs in with: your secret "GitHub", sent to GitHub',
    )
    expect(view.warning).toMatch(/without asking you/)

    expect((await answer(id)).isError).toBe(false)
    expect(await listRepos(ctx)).toMatchObject([
      { access: "write", trust: "trusted", secretName: "GitHub" },
    ])
    const listed = await call("list_repositories")
    expect(JSON.parse(listed.text).repositories).toEqual([
      {
        repository: "ada/shared",
        branch: "main",
        access: "write",
        trust: "trusted",
        sign_in: "secret",
        secret: "GitHub",
        visibility: "public",
        items: 0,
        two_way_items: 0,
        waiting_for_owner: 0,
      },
    ])
    expect(listed.text).not.toContain(PAT)
  })

  it("refuses what could not be linked before it asks", async () => {
    const { call } = await connect()

    for (const [args, why] of [
      [{ repository: "shared" }, /owner\/name/],
      [{ repository: "ada/none" }, /./],
      [{ branch: "../x" }, /branch name/],
      [{ access: "write" }, /needs a sign-in/],
      [{ sign_in: "github" }, /has not signed in to GitHub/],
      [{ sign_in: "secret" }, /Name the text secret/],
      [{ sign_in: "secret", secret: "nope" }, /request_secret/],
      [{ secret: "GitHub" }, /goes with sign_in/],
      [{ reason: "one\ntwo" }, /one line/],
    ] as const) {
      const told = await call("link_repository", args)
      expect(told.isError, JSON.stringify(args)).toBe(true)
      expect(told.text).toMatch(why)
    }

    expect((await call("unlink_repository")).text).toMatch(/not found/)
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("unlinks one, its items staying, while it is linked as the owner was shown", async () => {
    const { repoId } = await linkedNotes()
    const { call } = await connect()

    const told = await call("unlink_repository")
    expect(told.text).toContain("1 item linked to it")
    // Which items they are is the owner's to read.
    expect(told.text).not.toContain("Its items: notes")
    const first = await waiting()
    expect((await getPermissionView(ctx, first, PUBLIC))!.lines).toContain(
      "Its items: notes",
    )

    // The owner changed it since.
    const [repo] = await listRepos(ctx)
    await updateRepo(ctx, repoId, {
      trust: "trusted",
      access: "write",
      secretId: repo!.secretId,
    })
    expect(await answer(first)).toMatchObject({
      isError: true,
      text: expect.stringMatching(/changed since this was asked/),
    })
    expect(await listRepos(ctx)).toHaveLength(1)

    await call("unlink_repository", { reason: "As it is now." })
    expect((await answer(await waiting())).isError).toBe(false)
    expect(await listRepos(ctx)).toEqual([])
    expect(await db().skill.count()).toBe(1)
    expect(await db().secret.count()).toBe(1)
  })

  it("syncs one once the owner agrees, and tells how it went in numbers", async () => {
    const { skillId } = await linkedNotes()
    const { call } = await connect()
    await saveSkillByOwner(ctx, skillId, {
      name: "notes",
      description: "Take better notes.",
      body: "Write it down.",
      tools: [],
      version: 1,
    })
    const pushes = () =>
      fake.requests.filter((request) => request.method === "PATCH").length
    const before = pushes()

    const told = await call("sync_repository")
    expect(told.isError).toBe(false)
    expect(told.text).not.toContain("both ways: notes")
    expect(pushes()).toBe(before)
    const id = await waiting()
    const view = (await getPermissionView(ctx, id, PUBLIC))!
    expect(view.lines).toContain("Synced both ways: notes")
    expect(view.decisions[0]!.label).toBe("Sync now")

    expect(await answer(id)).toEqual({
      isError: false,
      text: "Synced 1 item with ada/shared: 1 pushed.",
    })
    expect(pushes()).toBe(before + 1)
  })
})
