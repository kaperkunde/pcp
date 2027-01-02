import { randomUUID } from "node:crypto"

import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, revokeApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { ensureDefinition } from "../definition-rows"
import { decidePermission, getAccessProposal } from "../permissions"
import { createServer, getServer } from "../servers"
import { serverCreateData } from "../server-meta"
import { writePcpAccess } from "../services/changes"
import {
  parseServiceDefinition,
  serviceDefinitionHash,
} from "../services/definition"
import { loadService } from "../services/services"
import { scratchDatabase } from "../test-db"
import { setToolAccess } from "../tool-access"
import { syncServerTools } from "../upstream"
import { setupVault } from "../vault"
import {
  deviceChannel,
  forgetChannels,
  hold,
  noteApproval,
  pageOf,
  postTurn,
  setCallState,
  speak,
  speakerChannel,
} from "./channel"
import { FAKE_PUBLIC_URL, type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import { newTurnId } from "./ids"
import { forgetVoiceLink } from "./link"
import { rulesAgain } from "./session-task"
import { requestAccess } from "./sessions"
import type { TurnBody } from "./turns"

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
/** What a route does once it answered. */
let later: Array<() => unknown> = []
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (task: () => unknown) => later.push(task),
}))
vi.mock("@/lib/server/upkeep", () => ({ requestUpkeep: () => {} }))

const routes = {
  sessions: await import("@/app/api/voice/v1/sessions/route"),
  providers: await import("@/app/api/voice/v1/sessions/providers/route"),
  options:
    await import("@/app/api/voice/v1/sessions/providers/[provider_id]/options/route"),
  readiness:
    await import("@/app/api/voice/v1/sessions/providers/[provider_id]/readiness/route"),
  join: await import("@/app/api/voice/v1/conversations/[voice_id]/session/route"),
  state:
    await import("@/app/api/voice/v1/conversations/[voice_id]/state/route"),
  turns:
    await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route"),
  remove: await import("@/app/api/voice/v1/conversations/delete/route"),
  rename: await import("@/app/api/voice/v1/sessions/[session_id]/rename/route"),
}

const VOICE = `vc_${"h".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
/** The first service, as Claude Code's, and one of another maker. */
let one: FakeSessions
let two: FakeSessions
let oneId: string
let twoId: string

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  later = []
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx)
  ;[one, two] = await Promise.all([
    startFakeSessions(),
    startFakeSessions({ choices: true }),
  ])
  const add = async (name: string, { url }: FakeSessions) =>
    (await createServer(ctx, { name, url, authType: "none" })).id
  oneId = await add("One", one)
  twoId = await add("Two", two)
  // The first look reads the servers' tools.
  await call("providers", "GET", "/sessions/providers")
  for (const id of [oneId, twoId]) {
    for (const tool of USED) await level(id, tool, "allowed")
  }
})

afterEach(async () => {
  forgetVoiceLink()
  forgetChannels()
  await Promise.all([one.close(), two.close()])
  await cleanup()
})

const USED = [
  "start_session",
  "send_message",
  "session_status",
  "list_sessions",
  "archive_session",
]

const level = (
  serverId: string,
  tool: string,
  access: "allowed" | "ask" | "blocked",
) => setToolAccess(ctx, phone.tokenId, serverId, tool, access)

async function call(
  route: keyof typeof routes,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  params: Record<string, string> = {},
) {
  const handler = (
    routes[route] as unknown as Record<
      string,
      (
        request: Request,
        context: { params: Promise<Record<string, string>> },
      ) => Promise<Response>
    >
  )[method]!
  const response = await handler(
    new Request(`${FAKE_PUBLIC_URL}/api/voice/v1${path}`, {
      method,
      headers: phone.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(params) },
  )
  for (const task of later.splice(0)) await task()
  const said = await response.text()

  return { status: response.status, body: said ? JSON.parse(said) : null }
}

const how = { lang: "en", expressive: false, device_tools: [] }

const join = (session_id: string, provider: string | null, more = {}) =>
  call(
    "join",
    "POST",
    `/conversations/${VOICE}/session`,
    { session_id, provider, ...how, ...more },
    { voice_id: VOICE },
  )

const start = (more = {}) =>
  call("sessions", "POST", "/sessions", {
    voice_id: VOICE,
    repo: "ada/new",
    branch: null,
    title: null,
    ...how,
    ...more,
  })

const end = () =>
  call(
    "state",
    "POST",
    `/conversations/${VOICE}/state`,
    { state: "ended", at: "" },
    { voice_id: VOICE },
  )

const remove = async (more = {}) =>
  (
    await call("remove", "POST", "/conversations/delete", {
      conversations: [{ voice_id: VOICE, session_id: null, ...more }],
    })
  ).body.conversations[0]

let n = 0
const turn = (over: Partial<TurnBody> = {}): TurnBody => ({
  turn_id: newTurnId(),
  n: ++n,
  at: new Date().toISOString(),
  lang: "en",
  heard: "What is the state?",
  typed: false,
  go_ahead: false,
  local: [],
  handled_locally: false,
  interrupted: null,
  answer_to: null,
  option_id: null,
  session_id: null,
  session_attached: false,
  ...over,
})

const channel = () => deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
const sent = (fake: FakeSessions, tool = "send_message") =>
  fake.calls.filter((each) => each.tool === tool).map(({ args }) => args)
const idIn = (args: Record<string, unknown>) =>
  /vc_[a-z0-9]{26}/.exec(String(args.message ?? args.task))![0]
const says = (text: string) => ({
  kind: "speak" as const,
  text,
  lang: null,
  status: null,
  options: null,
  interrupt: false,
})

describe("renaming a session", () => {
  const rename = (title: string, provider = twoId) =>
    call(
      "rename",
      "POST",
      `/sessions/session_1/rename?provider=${provider}`,
      { title },
      { session_id: "session_1" },
    )
  const titles = () =>
    sent(two, "rename_session").map((args) => args.title as string)
  const answer = (body: { error: { request_id: string } }, say: "allow_once") =>
    decidePermission(ctx, body.error.request_id, say, {
      publicUrl: FAKE_PUBLIC_URL,
    })

  it("gives it the title, one it had before too", async () => {
    await level(twoId, "rename_session", "allowed")

    for (const title of [" Plan ", "Trip", "Plan"]) {
      expect((await rename(title)).status).toBe(204)
    }
    expect(titles()).toEqual(["Plan", "Trip", "Plan"])
    expect(sent(two, "rename_session")[0]).toEqual({
      session_id: "session_1",
      title: "Plan",
    })
  })

  it("asks the owner where the level asks, and runs their yes once", async () => {
    const asked = await rename("Plan")
    expect(asked).toMatchObject({
      status: 403,
      body: { error: { code: "needs_owner", kind: "permission" } },
    })
    // Still waiting: the same request, and nothing ran.
    expect((await rename("Plan")).body.error.request_id).toBe(
      asked.body.error.request_id,
    )
    expect(titles()).toEqual([])

    await answer(asked.body, "allow_once")
    expect((await rename("Plan")).status).toBe(204)
    expect(titles()).toEqual(["Plan"])
    // That yes was for one rename.
    expect((await rename("Trip")).body.error.code).toBe("needs_owner")
    expect(titles()).toEqual(["Plan"])
  })

  it("takes an earlier yes for no other title", async () => {
    const first = await rename("Plan")
    await rename("Trip")
    await answer(first.body, "allow_once")
    expect((await rename("Trip")).body.error.code).toBe("needs_owner")
    expect(titles()).toEqual(["Plan"])
  })

  it("says why it did not", async () => {
    await level(twoId, "rename_session", "blocked")
    expect((await rename("Plan")).body.error.code).toBe("blocked")
    const { body } = await call("providers", "GET", "/sessions/providers")
    expect(
      body.providers.find((each: { id: string }) => each.id === twoId).offers
        .rename,
    ).toBe(false)

    // The first service has no such tool.
    expect((await rename("Plan", oneId)).body.error.code).toBe("not_found")

    await level(twoId, "rename_session", "allowed")
    for (const title of ["", "  ", "a\nb", "x".repeat(201)]) {
      expect((await rename(title)).body.error.code).toBe("validation")
    }
    two.failRename = true
    expect((await rename("Plan")).body.error.code).toBe("upstream")
    two.failRename = false
    expect((await rename("Plan")).status).toBe(204)
  })

  it("is part of the access the phone asks for", async () => {
    const { request_id } = await requestAccess(phone.scope, twoId)
    expect(JSON.stringify(await getAccessProposal(ctx, request_id))).toContain(
      '"rename_session"',
    )
    // Proposed only: until the owner saves it, a rename asks.
    expect((await rename("Plan")).body.error.code).toBe("needs_owner")
  })
})

describe("what there is to choose from", () => {
  it("lists every sessions service with what it offers", async () => {
    const { body } = await call("providers", "GET", "/sessions/providers")

    expect(body.providers).toMatchObject([
      {
        id: oneId,
        name: "One",
        default: true,
        state: "needs_access",
        offers: {
          models: false,
          environments: false,
          connectors: true,
          rename: false,
        },
      },
      {
        id: twoId,
        name: "Two",
        default: false,
        offers: {
          models: true,
          environments: true,
          connectors: false,
          rename: true,
        },
      },
    ])
  })

  it("lists the open sessions of each, and says which it cannot", async () => {
    await level(twoId, "list_sessions", "ask")
    await join("session_1", oneId)
    const { body } = await call("sessions", "GET", "/sessions")

    expect(body.sessions).toMatchObject([
      { provider: oneId, session_id: "session_1", voice_id: VOICE },
      { provider: oneId, session_id: "session_old", voice_id: null },
    ])
    // Named, never asked: looking is no reason for a request.
    expect(body.left).toMatchObject([
      { provider: twoId, code: "setup_required" },
    ])
    expect(sent(two, "list_sessions")).toEqual([])

    await level(twoId, "list_sessions", "allowed")
    const only = await call("sessions", "GET", `/sessions?provider=${twoId}`)
    expect(only.body).toMatchObject({
      sessions: [{ provider: twoId, voice_id: null }, { provider: twoId }],
      left: [],
    })
    expect(
      (await call("sessions", "GET", "/sessions?provider=nope")).status,
    ).toBe(404)
    expect((await call("sessions", "GET", "/sessions?limit=0")).status).toBe(
      400,
    )
  })

  it("lists the models and environments of a service that has them", async () => {
    const options = (id: string) =>
      call("options", "GET", `/sessions/providers/${id}/options`, undefined, {
        provider_id: id,
      })

    expect((await options(oneId)).body).toEqual({
      provider: oneId,
      models: null,
      environments: null,
      left: [],
    })
    expect((await options(twoId)).body).toMatchObject({
      models: null,
      left: [{ what: "models" }, { what: "environments" }],
    })
    await level(twoId, "list_models", "allowed")
    await level(twoId, "list_environments", "allowed")
    expect((await options(twoId)).body).toEqual({
      provider: twoId,
      models: [
        { id: "small", name: "Small", default: true },
        { id: "large", name: "Large", default: false },
      ],
      environments: [{ id: "env_1", name: "Default", kind: "cloud" }],
      left: [],
    })
  })
})

describe("starting at a chosen service", () => {
  it("sends only what the service takes", async () => {
    const { status, body } = await start({
      provider: twoId,
      model: "large",
      environment_id: "env_1",
    })

    expect(status).toBe(201)
    expect(body).toMatchObject({ provider: twoId, session_id: "session_1" })
    expect(sent(two, "start_session")).toMatchObject([
      { repo: "ada/new", model: "large", environment_id: "env_1" },
    ])
    expect(sent(two, "start_session")[0]).not.toHaveProperty("connectors")
    expect(sent(one, "start_session")).toEqual([])
  })

  it("refuses a model where there is no choice, and starts nothing", async () => {
    expect((await start({ model: "large" })).status).toBe(400)
    expect(sent(one, "start_session")).toEqual([])

    // As every app before could: the default service, with its connectors.
    expect((await start()).body.provider).toBe(oneId)
    expect(sent(one, "start_session")).toMatchObject([{ connectors: true }])
  })

  it("asks again at another service when the owner changes their mind", async () => {
    await level(oneId, "start_session", "ask")
    const asked = await start()
    expect(asked.body.error?.code ?? asked.body.code).toBe("needs_owner")

    expect((await start({ provider: twoId })).body.provider).toBe(twoId)
    expect(channel()).toMatchObject({ provider: twoId, next: null })
    expect(sent(one, "start_session")).toEqual([])
  })
})

describe("whether a repository can start at a service", () => {
  const readiness = async (id: string, query = "repo=ada/new") =>
    call(
      "readiness",
      "GET",
      `/sessions/providers/${id}/readiness?${query}`,
      undefined,
      { provider_id: id },
    )
  const env = (
    id: string,
    repo: string | null,
    branch: string | null,
    more: object = {},
  ) => ({
    id,
    name: `${repo}@${branch}`,
    kind: "cloud",
    bindings: [{ repo, branch, default_branch_only: false }],
    automatic: "match",
    ...more,
  })
  const bound = (...environments: object[]) => {
    two.environments = { environments, next_cursor: null, complete: true }
  }
  const starts = () => sent(two, "start_session")

  beforeEach(async () => {
    for (const id of [oneId, twoId]) {
      await level(id, "get_session", "allowed")
      await level(id, "answer_question", "allowed")
    }
    await level(twoId, "list_environments", "allowed")
  })

  it("needs no environment where the service takes none, or ties none", async () => {
    expect((await readiness(oneId)).body).toEqual({
      provider: oneId,
      repo: "ada/new",
      branch: null,
      state: "ready",
      environment: null,
      blocker: null,
      setup: null,
      left: [],
    })
    bound(env("env_any", null, null, { automatic: "fallback" }))
    expect((await readiness(twoId)).body).toMatchObject({
      state: "ready",
      environment: { id: "env_any" },
    })
    // One for the default branch only: whether "main" is that, nobody said.
    bound(
      env("env_default", null, null, {
        automatic: "fallback",
        bindings: [{ repo: null, branch: null, default_branch_only: true }],
      }),
    )
    expect((await readiness(twoId)).body.state).toBe("unknown")
  })

  it("finds the environment of the repository and branch, and the start leaves it to the service", async () => {
    bound(
      env("env_dev", "ada/new", "develop"),
      env("env_main", "Ada/New", "main"),
      env("env_old", "ada/old", "main"),
    )
    // Without a branch it is the one start_session names as its default.
    expect((await readiness(twoId)).body).toMatchObject({
      branch: "main",
      state: "ready",
      environment: { id: "env_main" },
    })
    expect(
      (await readiness(twoId, "repo=ada/new&branch=develop")).body,
    ).toMatchObject({ state: "ready", environment: { id: "env_dev" } })
    expect(sent(two, "list_environments")[0]).toEqual({ limit: 100 })
    expect(starts()).toEqual([])

    expect((await start({ provider: twoId })).status).toBe(201)
    expect(starts()).toHaveLength(1)
    expect(starts()[0]).not.toHaveProperty("environment_id")
  })

  it("refuses a start with no environment before anything is sent, and starts once there is one", async () => {
    bound(env("env_old", "ada/old", "main"))
    expect((await readiness(twoId)).body).toMatchObject({
      state: "blocked",
      environment: null,
      blocker: {
        code: "no_environment",
        url: expect.stringMatching(`/servers/${twoId}$`),
        environments: [],
      },
    })

    const refused = await start({ provider: twoId })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: "needs_owner",
      kind: "setup",
      request_id: null,
      blocker: { code: "no_environment" },
    })
    expect(starts()).toEqual([])

    // The same for one that has none at all yet.
    bound()
    expect((await readiness(twoId)).body.state).toBe("blocked")

    bound(env("env_new", "ada/new", "main"))
    expect((await start({ provider: twoId })).status).toBe(201)
    expect(starts()).toHaveLength(1)
  })

  it("never starts a second session after a restart and a refusal", async () => {
    bound(env("env_new", "ada/new", "main"))
    await start({ provider: twoId })
    forgetChannels()
    bound()
    expect((await start({ provider: twoId })).status).toBe(403)
    bound(env("env_new", "ada/new", "main"))
    expect((await start({ provider: twoId })).status).toBe(409)
    expect(starts()).toHaveLength(1)
  })

  it("keeps the call where it is when a switch has no environment", async () => {
    await start()
    bound()
    const answer = await start({ provider: twoId, switch_id: "s1" })

    expect(answer.body.error.blocker.code).toBe("no_environment")
    expect(channel()).toMatchObject({ provider: oneId, next: null })
  })

  it("asks which where several fit, and says when a choice is stale", async () => {
    bound(
      env("env_a", "ada/new", "main"),
      env("env_b", "ada/new", null),
      env("env_old", "ada/old", "main"),
    )
    expect((await readiness(twoId)).body.blocker).toMatchObject({
      code: "choose_environment",
      environments: [{ id: "env_a" }, { id: "env_b" }],
    })
    const chosen = (id: string) =>
      readiness(twoId, `repo=ada/new&environment_id=${id}`)
    expect((await chosen("env_b")).body.environment.id).toBe("env_b")
    expect((await chosen("env_old")).body.blocker.code).toBe(
      "environment_mismatch",
    )
    expect((await chosen("env_gone")).body.blocker.code).toBe(
      "environment_gone",
    )
    expect(
      (await start({ provider: twoId, environment_id: "env_gone" })).status,
    ).toBe(403)
    expect(starts()).toEqual([])
    expect(
      (await start({ provider: twoId, environment_id: "env_b" })).status,
    ).toBe(201)
    expect(starts()).toMatchObject([{ environment_id: "env_b" }])
  })

  it("is unknown, never ready, where the service does not say, and starts all the same", async () => {
    // Says nothing of repositories, as a service of before.
    expect((await readiness(twoId)).body).toMatchObject({
      state: "unknown",
      environment: null,
      blocker: null,
      left: [],
    })
    // What it lists is not all there is.
    bound(env("env_old", "ada/old", "main"))
    two.environments.complete = false
    expect((await readiness(twoId)).body.state).toBe("unknown")
    bound(env("env_old", "ada/old", "main", { bindings: null }))
    expect((await readiness(twoId)).body.state).toBe("unknown")
    two.failEnvironments = true
    expect((await readiness(twoId)).body).toMatchObject({
      state: "unknown",
      left: [{ message: expect.any(String) }],
    })
    await level(twoId, "list_environments", "ask")
    expect((await readiness(twoId)).body).toMatchObject({
      state: "unknown",
      left: [{ code: "setup_required" }],
    })

    expect((await start({ provider: twoId })).status).toBe(201)
  })

  describe("where the service can make one", () => {
    const NAME = "PCP ada/new"
    const made = (more: object = {}) =>
      env("env_made", "ada/new", "main", {
        name: NAME,
        automatic: "never",
        ...more,
      })
    const asks = () => sent(two, "create_environment")
    const go = (more = {}) => start({ provider: twoId, ...more })
    const answer = (id: string, how: "allow_once" | "decline") =>
      decidePermission(ctx, id, how, { publicUrl: FAKE_PUBLIC_URL })

    const reread = async () =>
      syncServerTools(ctx, (await getServer(ctx, twoId))!, {
        publicUrl: FAKE_PUBLIC_URL,
      })

    beforeEach(async () => {
      two.canMake = true
      two.onMake = () => {
        bound(made())
        return { environment: made(), created: true, note: "Made." }
      }
      bound(env("env_old", "ada/old", "main"))
      await reread()
    })

    it("only says so when asked, and makes it once the owner allows the start to", async () => {
      expect((await readiness(twoId)).body).toMatchObject({
        state: "unknown",
        blocker: null,
        setup: {
          name: NAME,
          repos: ["ada/new"],
          default_hosts: true,
          allowed_hosts: [],
        },
      })
      expect(asks()).toEqual([])
      expect(await db().permissionRequest.count()).toBe(0)

      const { status, body } = await go()
      expect(status).toBe(403)
      expect(body.error).toMatchObject({
        code: "needs_owner",
        kind: "permission",
        request_id: expect.any(String),
      })
      // The same again is the same request, and nothing was made yet.
      expect((await go()).body.error.request_id).toBe(body.error.request_id)
      expect([...asks(), ...starts()]).toEqual([])

      await answer(body.error.request_id, "allow_once")
      const started = await go()
      expect(started.status).toBe(201)
      expect(asks()).toEqual([
        {
          name: NAME,
          repos: ["ada/new"],
          default_hosts: true,
          allowed_hosts: [],
        },
      ])
      expect(starts()).toMatchObject([{ environment_id: "env_made" }])
    })

    it("uses the one it made for the next start, and never starts twice after a restart", async () => {
      await level(twoId, "create_environment", "allowed")
      const first = await go()
      expect(first.status).toBe(201)
      expect(first.body.note).toContain("Made.")

      forgetChannels()
      expect((await go()).status).toBe(409)
      expect((await go({ switch_id: "s1" })).status).toBe(201)
      expect(asks()).toHaveLength(1)
      expect(starts()).toMatchObject([
        { environment_id: "env_made" },
        { environment_id: "env_made" },
      ])
    })

    it("leaves one that the service comes to by itself to the service", async () => {
      await level(twoId, "create_environment", "allowed")
      two.onMake = () => ({
        environment: made({ automatic: "match" }),
        created: true,
        note: "",
      })
      expect((await go()).status).toBe(201)
      expect(starts()[0]).not.toHaveProperty("environment_id")
    })

    it("names it still when the start itself waits for the owner", async () => {
      await level(twoId, "create_environment", "allowed")
      await level(twoId, "start_session", "ask")
      const asked = await go()
      expect(asked.body.error.kind).toBe("permission")
      expect((await go()).status).not.toBe(201)
      expect(await db().permissionRequest.count()).toBe(1)
      await answer(asked.body.error.request_id, "allow_once")
      expect((await go()).status).toBe(201)
      expect(starts()).toMatchObject([{ environment_id: "env_made" }])
    })

    it("tells why it failed after a yes, and starts nothing", async () => {
      two.onMake = null
      const asked = await go()
      await answer(asked.body.error.request_id, "allow_once")
      const failed = await go()
      expect(failed.status).toBe(502)
      expect(failed.body.error.message).toContain("GitHub is not connected.")
      expect(asks()).toHaveLength(1)
      expect(starts()).toEqual([])
    })

    it("starts nothing after a no, or in one that is not for it", async () => {
      const asked = await go()
      await answer(asked.body.error.request_id, "decline")
      expect((await go()).status).not.toBe(201)
      expect(asks()).toEqual([])

      await level(twoId, "create_environment", "allowed")
      two.onMake = () => ({
        environment: env("env_x", "ada/old", "main", { name: NAME }),
        created: false,
        note: "It was there.",
      })
      const other = await go()
      expect(other.status).toBe(403)
      expect(other.body.error.blocker.code).toBe("environment_mismatch")
      expect(starts()).toEqual([])
    })

    it("makes none for a named branch, where nobody may, or where it would hold no repository", async () => {
      const onBranch = await go({ branch: "develop" })
      expect(onBranch.body.error).toMatchObject({
        kind: "setup",
        blocker: { code: "no_environment" },
      })
      expect(onBranch.body.error.message).toContain("leave the branch out")
      expect(
        (await readiness(twoId, "repo=ada/new&branch=develop")).body,
      ).toMatchObject({ state: "blocked", setup: null })

      await level(twoId, "create_environment", "blocked")
      expect((await go()).body.error.kind).toBe("setup")

      await level(twoId, "create_environment", "allowed")
      two.canMake = "no_repos"
      await reread()
      expect((await go()).body.error.kind).toBe("setup")
      expect(asks()).toEqual([])
    })

    it("makes none where one is there to choose, or the service does not say", async () => {
      await level(twoId, "create_environment", "allowed")
      bound(env("env_hers", "ada/new", "main", { automatic: "never" }))
      expect((await go()).body.error.blocker).toMatchObject({
        code: "choose_environment",
        environments: [{ id: "env_hers" }],
      })
      two.environments.complete = false
      expect((await go()).status).toBe(201)
      expect(asks()).toEqual([])
    })
  })

  it("names what is to be set up first, and refuses what it cannot look up", async () => {
    await level(twoId, "send_message", "ask")
    expect((await readiness(twoId)).body).toMatchObject({
      state: "blocked",
      blocker: { code: "needs_access", url: null },
    })
    expect(sent(two, "list_environments")).toEqual([])

    expect((await readiness("gone")).status).toBe(404)
    expect((await readiness(twoId, "repo=")).status).toBe(400)
    expect((await readiness(twoId, "repo=nope")).status).toBe(400)
    expect(
      (await readiness(oneId, "repo=ada/new&environment_id=env_1")).status,
    ).toBe(400)
  })
})

describe("a session without a repository", () => {
  let three: FakeSessions
  let threeId: string
  const readiness = (id: string, query = "") =>
    call(
      "readiness",
      "GET",
      `/sessions/providers/${id}/readiness?${query}`,
      undefined,
      { provider_id: id },
    )
  const starts = (fake: FakeSessions) => sent(fake, "start_session")

  beforeEach(async () => {
    three = await startFakeSessions({ choices: true, repoOptional: true })
    threeId = (
      await createServer(ctx, {
        name: "Three",
        url: three.url,
        authType: "none",
      })
    ).id
    await call("providers", "GET", "/sessions/providers")
    for (const id of [twoId, threeId]) {
      for (const tool of [
        ...USED,
        "get_session",
        "answer_question",
        "list_environments",
      ]) {
        await level(id, tool, "allowed")
      }
    }
  })

  afterEach(() => three.close())

  it("starts with repo left out, looks for no environment and tells the session", async () => {
    three.environments = { environments: [], complete: true }
    expect((await readiness(threeId)).body).toEqual({
      provider: threeId,
      repo: null,
      branch: null,
      state: "ready",
      environment: null,
      blocker: null,
      setup: null,
      left: [],
    })

    const { status, body } = await start({ provider: threeId, repo: null })
    expect(status).toBe(201)
    expect(body.session_id).toBe("session_1")
    expect(sent(three, "list_environments")).toEqual([])
    expect(starts(three)).toHaveLength(1)
    expect(Object.keys(starts(three)[0]!)).toEqual(["task"])
    // The reminder after a compaction has it too.
    for (const words of [starts(three)[0]!.task, rulesAgain(channel().task!)]) {
      expect(words).toContain("started without a repository")
      expect(words).toContain("session_add_repository")
      expect(words).toContain("Only if you have no such tool")
    }
  })

  it("says nothing of it to a session that has one, or was joined", async () => {
    await start({ provider: threeId })
    expect(starts(three)).toMatchObject([{ repo: "ada/new" }])
    expect(starts(three)[0]!.task).not.toContain("without a repository")
    expect(starts(three)[0]!.task).not.toContain("session_add_repository")

    await join("session_old", threeId)
    expect(sent(three)[0]!.message).not.toContain("without a repository")
  })

  it("is refused before anything is sent where the service needs one", async () => {
    await level(twoId, "send_message", "ask")
    expect((await readiness(twoId)).body).toMatchObject({
      repo: null,
      state: "blocked",
      blocker: { code: "needs_repo", url: null },
    })
    await level(twoId, "send_message", "allowed")

    const refused = await start({ provider: twoId, repo: null })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatchObject({
      code: "validation",
      field: "repo",
      message: expect.stringContaining("Two"),
    })
    expect(starts(two)).toEqual([])
    expect((await start({ provider: twoId })).status).toBe(201)
  })

  it("never starts a second session after a restart and that refusal", async () => {
    await start({ provider: twoId })
    forgetChannels()
    expect((await start({ provider: twoId, repo: null })).status).toBe(400)
    expect((await start({ provider: twoId })).status).toBe(409)
    expect(starts(two)).toHaveLength(1)
  })

  it("takes no branch, and only an environment that is there and tied to no repository", async () => {
    expect((await readiness(threeId, "branch=main")).status).toBe(400)
    expect(
      (await start({ provider: threeId, repo: null, branch: "main" })).status,
    ).toBe(400)

    const named = (id: string, repo: string | null) => ({
      id,
      name: "Cloud",
      kind: "cloud",
      bindings: [{ repo, branch: null, default_branch_only: false }],
      automatic: "never",
    })
    three.environments = {
      environments: [named("env_any", null), named("env_old", "ada/old")],
      complete: true,
    }
    const code = async (id: string) =>
      (await readiness(threeId, `environment_id=${id}`)).body.blocker?.code
    expect(await code("env_gone")).toBe("environment_gone")
    expect(await code("env_old")).toBe("environment_mismatch")
    expect(await code("env_any")).toBeUndefined()

    const chosen = { provider: threeId, repo: null }
    expect((await start({ ...chosen, environment_id: "env_old" })).status).toBe(
      403,
    )
    expect(starts(three)).toEqual([])
    expect((await start({ ...chosen, environment_id: "env_any" })).status).toBe(
      201,
    )
    expect(starts(three)).toMatchObject([{ environment_id: "env_any" }])
  })
})

describe("joining a session that is there", () => {
  it("tells it of the call without touching its work, once", async () => {
    const { status, body } = await join("session_old", oneId)
    expect(status).toBe(200)
    expect(body).toMatchObject({
      provider: oneId,
      session_id: "session_old",
      state: "working",
    })

    const [message, ...more] = sent(one)
    expect(more).toEqual([])
    expect(message).toMatchObject({ session_id: "session_old" })
    expect(message!.message).toContain("Your work stays as it is")
    expect(message).not.toHaveProperty("interrupt")
    expect(idIn(message!)).not.toBe(VOICE)

    // Posted again, it changes nothing.
    expect((await join("session_old", oneId)).body.session_id).toBe(
      "session_old",
    )
    expect(sent(one)).toHaveLength(1)

    const speaker = speakerChannel(ctx.vaultId, "its-token", idIn(message!))
    expect(speaker).toBe(channel())
    expect(speaker.voiceId).toBe(VOICE)
  })

  it("knows where that session is shown", async () => {
    const url = "https://claude.ai/code/session_old"
    one.status = { state: "waiting", session: { id: "session_old", url } }
    await join("session_old", oneId)
    expect(pageOf(channel())).toBe(url)
  })

  it("refuses one that is over", async () => {
    one.status = { state: "done" }
    expect((await join("session_old", oneId)).status).toBe(409)
    expect(sent(one)).toEqual([])
    expect(channel().sessionId).toBeNull()
  })

  it("tells it when the call ends, unless its waiting call says so", async () => {
    await join("session_old", oneId)
    await end()
    expect(sent(one)).toHaveLength(2)
    expect(sent(one)[1]!.message).toContain("no longer with this session")
    await end()
    expect(sent(one)).toHaveLength(2)

    setCallState(channel(), "live")
    await join("session_old", oneId)
    expect(sent(one)).toHaveLength(3)
    const held = hold(channel(), { kind: "listen", ms: 10_000 })
    await end()
    expect((await held).by).toBe("ended")
    expect(sent(one)).toHaveLength(3)
  })

  it("asks the owner where the phone may not write to it, once", async () => {
    await level(oneId, "send_message", "ask")
    const asked = await join("session_old", oneId)
    const said = asked.body.error ?? asked.body
    expect(said.code).toBe("needs_owner")
    expect(channel().sessionId).toBeNull()

    await decidePermission(ctx, said.request_id, "allow_once", {
      publicUrl: FAKE_PUBLIC_URL,
    })
    const [message] = sent(one)
    // It speaks before the phone asks again: it is on the call.
    speakerChannel(ctx.vaultId, "its-token", idIn(message!))
    expect(channel().sessionId).toBe("session_old")
    expect((await join("session_old", oneId)).status).toBe(200)
    expect(sent(one)).toHaveLength(1)
  })
})

describe("switching during a call", () => {
  it("moves to another service's session, and leaves the first at work", async () => {
    await start()
    const first = speakerChannel(ctx.vaultId, "token-1", VOICE)
    speak(first, says("The tests are green."))
    postTurn(first, turn({ heard: "Good. And the docs?" }))
    const held = hold(first, { kind: "ask", ms: 10_000 })

    await join("session_old", twoId, { handover: true })
    expect((await held).by).toBe("moved")
    const [message] = sent(two)
    expect(message!.message).toContain("The tests are green.")

    // The first can say nothing more, whatever it tries.
    expect(() => speakerChannel(ctx.vaultId, "token-1", VOICE)).toThrow(
      "another session",
    )
    const now = speakerChannel(ctx.vaultId, "token-2", idIn(message!))
    expect(now).toMatchObject({ sessionId: "session_old", provider: twoId })
    // What was said and not yet heard is the new one's.
    expect(
      (await hold(now, { kind: "listen", ms: 10_000 })).turns,
    ).toHaveLength(1)
    expect(sent(one, "archive_session")).toEqual([])

    // What it asks of the owner still shows on the phone.
    noteApproval(
      ctx.vaultId,
      "token-1",
      {
        request_id: "r1",
        label: "Push",
        knock: false,
        revision: "",
        url: "https://x",
        at: "",
      },
      Date.now() + 60_000,
    )
    expect(now.approvals.get("r1")).toMatchObject({ own: false })
  })

  it("hands on nothing of the call unless the phone asks for it", async () => {
    await start()
    speak(speakerChannel(ctx.vaultId, "token-1", VOICE), says("A private line"))
    await join("session_old", twoId)
    expect(sent(two)[0]!.message).not.toContain("A private line")
  })

  it("sends a late turn for the first session to the new one", async () => {
    await start()
    await join("session_old", twoId)
    const { body } = await call(
      "turns",
      "POST",
      `/conversations/${VOICE}/turns`,
      turn({ session_id: "session_1", session_attached: true }),
      { voice_id: VOICE },
    )

    expect(body.route).toBe("message")
    expect(sent(one)).toEqual([])
    expect(sent(two).at(-1)).toMatchObject({ session_id: "session_old" })
    expect(sent(two).at(-1)!.message).toContain("What is the state?")
  })

  it("starts a new session beside a joined one, which is told", async () => {
    await join("session_old", oneId)
    const joined = idIn(sent(one)[0]!)
    const [a, b] = await Promise.all([
      start({ provider: twoId, switch_id: "s1" }),
      start({ provider: twoId, switch_id: "s1" }),
    ])

    expect(a.body).toEqual(b.body)
    expect(sent(two, "start_session")).toHaveLength(1)
    const [task] = sent(two, "start_session")
    expect([VOICE, joined]).not.toContain(idIn(task!))
    expect(sent(one).at(-1)!.message).toContain("no longer with this session")
    expect(() => speakerChannel(ctx.vaultId, "t", joined)).toThrow()

    // And back again.
    await join("session_old", oneId)
    expect(channel()).toMatchObject({ sessionId: "session_old", guest: true })
  })

  it("stays with the first session when the switch fails", async () => {
    await start()
    speakerChannel(ctx.vaultId, "token-1", VOICE)
    two.failSend = true
    expect((await join("session_old", twoId)).status).toBeGreaterThan(399)
    expect(speakerChannel(ctx.vaultId, "token-1", VOICE).sessionId).toBe(
      "session_1",
    )
  })
})

describe("a session that takes no messages", () => {
  const PAGE = "https://agents.example/thread/1"
  const post = (body: TurnBody) =>
    call("turns", "POST", `/conversations/${VOICE}/turns`, body, {
      voice_id: VOICE,
    })

  beforeEach(async () => {
    await level(oneId, "get_session", "allowed")
    await level(twoId, "get_session", "allowed")
  })

  it("says why with its page, and gives the turn to its next listen", async () => {
    await start()
    speakerChannel(ctx.vaultId, "token-1", VOICE)
    one.page = PAGE
    one.refuseSend = "The last turn is not confirmed."
    one.status = { state: "unknown", pending_note: "Look at the thread." }
    const words = turn({ session_id: "session_1", session_attached: true })

    for (let tries = 0; tries < 2; tries++) {
      expect(await post(words)).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "takes_no_messages",
            session_id: "session_1",
            url: PAGE,
            state: "unknown",
            note: "Look at the thread.",
          },
        },
      })
    }
    expect(sent(one, "get_session")).toHaveLength(1)

    const heard = await hold(channel(), { kind: "listen", ms: 1_000 })
    expect(heard.turns.map((each) => each.turn.heard)).toEqual([words.heard])
    expect((await post(words)).body.route).toBe("duplicate")
    expect(sent(one)).toHaveLength(2)
  })

  it("goes by the refusal, also where nothing else is known", async () => {
    await level(oneId, "session_status", "ask")
    await level(oneId, "get_session", "ask")
    await start()
    one.refuseSend = "It is busy."
    const { body } = await post(
      turn({ session_id: "session_1", session_attached: true }),
    )

    expect(body.error).toMatchObject({
      code: "takes_no_messages",
      url: null,
      state: "unknown",
      note: "It is busy.",
    })
    // Explaining it asked the owner nothing.
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("is not what a service that fails is", async () => {
    await start()
    one.failSend = true
    const said = async () =>
      (await post(turn({ session_id: "session_1", session_attached: true })))
        .body.error.code

    expect(await said()).toBe("upstream")
    one.status = { state: "stalled" }
    expect(await said()).toBe("takes_no_messages")
  })

  it("is said at a join, and the call stays where it is", async () => {
    await start()
    speakerChannel(ctx.vaultId, "token-1", VOICE)
    two.page = PAGE
    two.refuseSend = "The last turn is not confirmed."
    two.status = { state: "unknown", pending_note: "Look at the thread." }

    expect(await join("session_old", twoId)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "takes_no_messages",
          session_id: "session_old",
          url: PAGE,
          note: "Look at the thread.",
        },
      },
    })
    expect(speakerChannel(ctx.vaultId, "token-1", VOICE).sessionId).toBe(
      "session_1",
    )

    // A state nobody can tell is no reason to refuse one that takes it.
    two.refuseSend = null
    expect(await join("session_old", twoId)).toMatchObject({
      status: 200,
      body: { state: "unknown", note: "Look at the thread." },
    })
    expect(channel().sessionId).toBe("session_old")
  })
})

describe("deleting a conversation that joined a session", () => {
  it("puts away what it started and keeps what it joined", async () => {
    await start()
    await join("session_old", twoId)
    const { sessions, left } = await remove()

    expect(sessions).toEqual(
      expect.arrayContaining([
        { session_id: "session_1", result: "archived" },
        { session_id: "session_old", result: "kept" },
      ]),
    )
    expect(left).toEqual([])
    expect(sent(one, "archive_session")).toHaveLength(1)
    expect(sent(two, "archive_session")).toEqual([])
    expect(sent(two).at(-1)!.message).toContain("no longer with this session")
  })

  it("still keeps it when PCP forgot the call and the phone says nothing", async () => {
    await join("session_old", oneId)
    forgetChannels()

    expect(await remove({ session_id: "session_old" })).toMatchObject({
      session: { session_id: "session_old", result: "kept" },
    })
    expect(sent(one, "archive_session")).toEqual([])
  })

  it("puts away each named session at its own service", async () => {
    await remove({
      sessions: [
        { session_id: "session_7", provider: twoId },
        { session_id: "session_8", provider: oneId, joined: true },
      ],
    })
    expect(sent(two, "archive_session")).toEqual([{ session_id: "session_7" }])
    expect(sent(one, "archive_session")).toEqual([])
  })
})

describe("a service whose sessions have no access to PCP", () => {
  /** Two's server as one a service of PCP's own registered. */
  async function serviceOf(
    env: Array<Record<string, unknown>>,
    access: { tokenId: string } | null = null,
  ): Promise<string> {
    const id = randomUUID()
    const definition = parseServiceDefinition({
      image: `ghcr.io/example/agent@sha256:${"a".repeat(64)}`,
      ports: [{ container: 5001 }],
      env,
      health: { kind: "http", port: 5001, path: "/health" },
      registers: { kind: "mcp", port: 5001, path: "/mcp" },
    })
    await db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "service",
        name: "Two service",
        slug: "two-service",
        description: "",
        url: "pcp:service",
        serviceSpec: {
          create: {
            plainDefinition: JSON.stringify(definition),
            hash: serviceDefinitionHash(ctx, definition),
            engine: "docker",
            plainContainerName: "pcp-two",
            env: "{}",
            registeredId: twoId,
          },
        },
      }),
    })
    await ensureDefinition(ctx, id)

    if (access) {
      const loaded = await loadService(ctx, id)
      await writePcpAccess(loaded, loaded.definition, {
        ...access,
        secretId: "none",
        url: "https://pcp.example.com/mcp",
      })
    }

    return id
  }

  const DECLARED = [
    { name: "PCP_MCP_URL", pcp: "address" },
    { name: "PCP_MCP_TOKEN", pcp: "token" },
  ]

  it("refuses to start or join a call there, with a link to set it up", async () => {
    const id = await serviceOf(DECLARED)

    for (const answer of [
      await start({ provider: twoId }),
      await join("session_1", twoId),
    ]) {
      expect(answer.body.error).toMatchObject({
        code: "needs_owner",
        message: expect.stringMatching(/cannot hear or speak/),
        kind: "setup",
        url: expect.stringMatching(`/servers/${id}#pcp-access$`),
      })
    }
    for (const tool of ["get_session", "answer_question"]) {
      await level(twoId, tool, "allowed")
    }
    const ready = await call(
      "readiness",
      "GET",
      `/sessions/providers/${twoId}/readiness?repo=ada/new`,
      undefined,
      { provider_id: twoId },
    )
    expect(ready.body.blocker).toMatchObject({
      code: "needs_pcp",
      url: expect.stringMatching(`/servers/${id}#pcp-access$`),
    })
    expect(two.calls.some(({ tool }) => tool === "start_session")).toBe(false)

    const { body } = await call("providers", "GET", "/sessions/providers")
    expect(
      Object.fromEntries(
        body.providers.map((entry: { id: string; pcp: { state: string } }) => [
          entry.id,
          entry.pcp.state,
        ]),
      ),
    ).toEqual({ [oneId]: "ready", [twoId]: "needs_access" })
  })

  it("starts one there once it has a token that works, and no more when that is revoked", async () => {
    const { id: tokenId } = await createApiToken(ctx, {
      name: "Two sessions",
      allowAllServers: true,
    })
    await serviceOf(DECLARED, { tokenId })

    expect((await start({ provider: twoId })).status).toBe(201)

    await revokeApiToken(ctx, tokenId)
    const { body } = await call("providers", "GET", "/sessions/providers")
    expect(
      body.providers.find((entry: { id: string }) => entry.id === twoId).pcp
        .state,
    ).toBe("needs_access")
  })

  it("starts one whose service does not say it uses PCP, with a word on where to set it up", async () => {
    const id = await serviceOf([])
    const answer = await start({ provider: twoId })

    expect(answer.status).toBe(201)
    expect(answer.body.note).toContain(`/servers/${id}#pcp-access`)
  })
})
