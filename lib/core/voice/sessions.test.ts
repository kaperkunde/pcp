import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import { db } from "../db"
import { decidePermission } from "../permissions"
import { createServer } from "../servers"
import { setToolAccess } from "../tool-access"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { createSkill } from "../skills"
import { writeCallSkills } from "./call-skills"
import {
  deviceChannel,
  pageOf,
  forgetChannels,
  speakerChannel,
  takeRules,
} from "./channel"
import { VoiceError } from "./errors"
import { type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import { START_SESSION_TIMEOUT_MS } from "./limits"
import { forgetVoiceLink, onOwnerAsked, onRequestEnded } from "./link"
import {
  answerPermissionPrompt,
  answerQuestion,
  checkCompaction,
  lookupSession,
  recentRepos,
  requestAccess,
  sendTurn,
  sessionsAccessMark,
  sessionsSetup,
  sessionView,
  START_LOOKUP,
  startSession,
  type StartInput,
} from "./sessions"

vi.mock("../request-log", async (original) => ({
  ...(await original<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(),
}))

/** Runs between a request being made and its answer. */
let whileAsked: ((id: string) => Promise<unknown>) | null = null
vi.mock("../agent/trigger", async (original) => ({
  ...(await original<typeof import("../agent/trigger")>()),
  startReview: async (_ctx: unknown, id: string) => {
    await whileAsked?.(id)
    return null
  },
}))

let signin: { signedIn: boolean; who: string | null } | null = null
vi.mock("../services/signin", async (original) => ({
  ...(await original<typeof import("../services/signin")>()),
  signinTarget: async () => (signin ? {} : null),
  statusReadable: async () => true,
  readSignin: async () => signin,
}))

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let fake: FakeSessions
let serverId: string

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  signin = null
  whileAsked = null
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: false })
  fake = await startFakeSessions()
})

afterEach(async () => {
  forgetVoiceLink()
  forgetChannels()
  await fake.close()
  await cleanup()
})

async function addService() {
  ;({ id: serverId } = await createServer(ctx, {
    name: "Claude sessions",
    url: fake.url,
    authType: "none",
  }))
}

async function allow(...tools: string[]) {
  // The first look reads the server's tools.
  await sessionsSetup(phone.scope)

  for (const tool of tools) {
    await setToolAccess(ctx, phone.tokenId, serverId, tool, "allowed")
  }
}

const ALL = [
  "start_session",
  "send_message",
  "session_status",
  "list_sessions",
  "get_session",
  "answer_question",
]

const voiceId = `vc_${"a".repeat(26)}`
const start: StartInput = {
  voiceId,
  repo: "ada/new",
  branch: null,
  title: null,
  lang: "en",
  expressive: true,
  deviceTools: ["calendar"],
}

const failure = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (error: unknown) => error,
  )
  expect(error).toBeInstanceOf(VoiceError)
  return error as VoiceError
}

const requestOf = (error: VoiceError) =>
  (error.extra as { request_id: string }).request_id

const made = (tool: string) => fake.calls.filter((call) => call.tool === tool)

describe("what is set up for sessions", () => {
  it("names the first step that is not done", async () => {
    expect(await sessionsSetup(phone.scope)).toMatchObject({
      state: "no_service",
      server: null,
      steps: {
        service: {
          done: false,
          url: "https://alice.pcp.gg/servers",
        },
      },
    })
    expect((await failure(recentRepos(phone.scope))).code).toBe(
      "setup_required",
    )

    await addService()
    expect(await sessionsSetup(phone.scope)).toMatchObject({
      state: "needs_access",
      server: { id: serverId, name: "Claude sessions" },
      steps: { service: { done: true }, access: { done: false } },
    })

    signin = { signedIn: false, who: null }
    expect(await sessionsSetup(phone.scope)).toMatchObject({
      state: "signed_out",
      steps: {
        sign_in: {
          done: false,
          url: `https://alice.pcp.gg/servers/${serverId}/sign-in`,
        },
      },
    })

    signin = { signedIn: true, who: "ada@example.com" }
    await allow(...ALL)
    expect(await sessionsSetup(phone.scope)).toMatchObject({
      state: "ready",
      steps: {
        sign_in: { done: true, who: "ada@example.com" },
        access: { done: true },
      },
    })
  })

  it("asks for access, written only when the owner saves", async () => {
    await addService()
    const first = await requestAccess(phone.scope)
    expect(first.label).toBe("Let this phone use Claude sessions")
    expect(first.url).toContain(`/permissions/${first.request_id}`)
    expect((await requestAccess(phone.scope)).request_id).toBe(first.request_id)
    expect((await sessionsSetup(phone.scope)).steps.access.done).toBe(false)
  })
})

describe("starting a session", () => {
  beforeEach(async () => {
    await addService()
    await allow(...ALL)
  })

  it("writes the first message itself, and once per voice id", async () => {
    const [one, two] = await Promise.all([
      startSession(phone.scope, start),
      startSession(phone.scope, start),
    ])
    const again = await startSession(phone.scope, start)

    expect(one).toEqual(two)
    expect(again).toEqual(one)
    expect(one.session_id).toBe("session_1")
    expect(made("start_session")).toHaveLength(1)
    expect(made("start_session")[0]!.args).toMatchObject({
      repo: "ada/new",
      connectors: true,
    })
    const task = made("start_session")[0]!.args.task as string
    expect(task).toContain(voiceId)
    expect(task).toContain("Start now")
    expect(task).toContain('search "iphone"')
    expect(task).toContain("never that approval")
  })

  it("starts again after a start that failed", async () => {
    fake.failStart = true
    await failure(startSession(phone.scope, start))
    fake.failStart = false

    expect((await startSession(phone.scope, start)).session_id).toBe(
      "session_1",
    )
  })

  it("looks for an id the start did not see", async () => {
    fake.seesId = false
    const delay = START_LOOKUP.delayMs
    START_LOOKUP.delayMs = 1

    try {
      expect((await startSession(phone.scope, start)).session_id).toBe(
        "session_1",
      )
    } finally {
      START_LOOKUP.delayMs = delay
    }

    expect(pageOf(deviceChannel(ctx.vaultId, phone.tokenId, voiceId))).toBe(
      "https://claude.ai/code/session_1",
    )
    expect(await lookupSession(phone.scope, "routine_1")).toMatchObject({
      session_id: "session_1",
    })
    expect(await lookupSession(phone.scope, "routine_2")).toMatchObject({
      session_id: null,
    })
  })

  it("knows the page of a session that only a later look found", async () => {
    fake.seesId = false
    const attempts = START_LOOKUP.attempts
    START_LOOKUP.attempts = 0

    try {
      expect((await startSession(phone.scope, start)).session_id).toBeNull()
      const channel = deviceChannel(ctx.vaultId, phone.tokenId, voiceId)
      expect(pageOf(channel)).toBeNull()

      await lookupSession(phone.scope, "routine_2")
      expect(channel.pages.size).toBe(0)

      // Before the owner's first turn names the session, too.
      await lookupSession(phone.scope, "routine_1")
      expect(channel.sessionId).toBe("session_1")
      expect(pageOf(channel)).toBe("https://claude.ai/code/session_1")
    } finally {
      START_LOOKUP.attempts = attempts
    }
  })

  it("does not take a call back to a session it left, found late", async () => {
    fake.seesId = false
    const attempts = START_LOOKUP.attempts
    START_LOOKUP.attempts = 0

    try {
      await startSession(phone.scope, start)
      const channel = deviceChannel(ctx.vaultId, phone.tokenId, voiceId)
      // At another session by now, which PCP has not seen either.
      channel.speakerId = `vc_${"c".repeat(26)}`

      await lookupSession(phone.scope, "routine_1")
      expect(channel.sessionId).toBeNull()
      expect(channel.pages.has("session_1")).toBe(true)
    } finally {
      START_LOOKUP.attempts = attempts
    }
  })

  it("tells it to leave what its own check blocked to the owner, shown where the app can", async () => {
    const other = `vc_${"b".repeat(26)}`
    await startSession(phone.scope, start)
    await startSession(phone.scope, {
      ...start,
      voiceId: other,
      canShow: true,
    })
    const [plain, shown] = made("start_session").map(({ args }) => args.task)

    for (const task of [plain, shown]) {
      expect(task).toContain("If your own app refuses something they asked for")
      expect(task).toContain("Never send such a statement yourself")
    }
    expect(plain).not.toContain('speak with "blocked"')
    expect(shown).toContain('speak with "blocked"')
  })

  it("asks the owner where the phone's level asks, and is blocked where they blocked", async () => {
    await setToolAccess(ctx, phone.tokenId, serverId, "start_session", "ask")
    const asked = await failure(startSession(phone.scope, start))
    expect(asked.code).toBe("needs_owner")
    expect(asked.extra).toMatchObject({ kind: "permission" })
    expect(made("start_session")).toHaveLength(0)

    const requestId = requestOf(asked)
    await decidePermission(ctx, requestId, "allow_once", {
      publicUrl: "https://alice.pcp.gg",
    })
    expect((await startSession(phone.scope, start)).session_id).toBe(
      "session_1",
    )
    expect(made("start_session")).toHaveLength(1)

    await setToolAccess(ctx, phone.tokenId, serverId, "send_message", "blocked")
    expect((await failure(sendTurn(phone.scope, "session_1", "hi"))).code).toBe(
      "blocked",
    )
  })

  it.each(["always", "allow_once"] as const)(
    "takes the session the owner's yes started (%s), never a second one",
    async (decision) => {
      await setToolAccess(ctx, phone.tokenId, serverId, "start_session", "ask")
      const asked = await failure(startSession(phone.scope, start))
      await decidePermission(ctx, requestOf(asked), decision, {
        publicUrl: "https://alice.pcp.gg",
      })

      expect(await startSession(phone.scope, start)).toMatchObject({
        session_id: "session_1",
        connectors: ["PCP"],
      })
      expect(await startSession(phone.scope, start)).toMatchObject({
        session_id: "session_1",
      })
      expect(made("start_session")).toHaveLength(1)
    },
  )

  it("does not ask twice for a turn sent again while the owner's yes runs it", async () => {
    await setToolAccess(ctx, phone.tokenId, serverId, "send_message", "ask")
    fake.sendDelayMs = 700
    const shown: string[] = []
    const stop = onOwnerAsked(({ requestId }) => void shown.push(requestId))
    const asked = await failure(sendTurn(phone.scope, "session_1", "hello"))
    let again: Promise<void> | null = null
    // What the phone does the moment it hears of the yes.
    const heard = onRequestEnded(() => {
      again = sendTurn(phone.scope, "session_1", "hello")
    })
    await decidePermission(ctx, requestOf(asked), "allow_once", {
      publicUrl: "https://alice.pcp.gg",
    })
    await again
    heard()
    stop()

    expect(again).not.toBeNull()
    expect(shown).toEqual([requestOf(asked)])
    expect(made("send_message")).toHaveLength(1)
  })

  it("does not start another for a call whose first start PCP forgot", async () => {
    await startSession(phone.scope, start)
    // PCP restarted.
    forgetChannels()

    for (let i = 0; i < 2; i++) {
      expect((await failure(startSession(phone.scope, start))).code).toBe(
        "conflict",
      )
    }
    expect(made("start_session")).toHaveLength(1)
  })

  it("looks for the id only within the start's own time", async () => {
    fake.seesId = false
    fake.listDelayMs = 60_000
    const delay = START_LOOKUP.delayMs
    START_LOOKUP.delayMs = 1
    // The start took all but the last moment of its time.
    const now = Date.now.bind(Date)
    let ahead = 0
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + ahead)

    try {
      fake.onStart = () => (ahead = START_SESSION_TIMEOUT_MS - 1_000)

      expect(await startSession(phone.scope, start)).toMatchObject({
        session_id: null,
        routine_id: "routine_1",
      })
    } finally {
      START_LOOKUP.delayMs = delay
      clock.mockRestore()
    }
  })

  it("shows no card for a request answered before it could", async () => {
    await setToolAccess(ctx, phone.tokenId, serverId, "send_message", "ask")
    const shown: string[] = []
    const stop = onOwnerAsked(({ requestId }) => void shown.push(requestId))
    whileAsked = (id) =>
      decidePermission(ctx, id, "decline", {
        publicUrl: "https://alice.pcp.gg",
      })
    await sendTurn(phone.scope, "session_1", "one").catch(() => {})
    expect(shown).toEqual([])

    whileAsked = null
    await sendTurn(phone.scope, "session_1", "two").catch(() => {})
    expect(shown).toHaveLength(1)
    stop()
  })

  it("marks a change of what the phone may use, by its token alone", async () => {
    const before = await sessionsAccessMark(phone.scope)
    expect(await sessionsAccessMark(phone.scope)).toBe(before)
    const other = await signInPhone(ctx, { name: "Other" })
    await setToolAccess(ctx, other.tokenId, serverId, "send_message", "blocked")
    expect(await sessionsAccessMark(phone.scope)).toBe(before)
    await setToolAccess(ctx, phone.tokenId, serverId, "send_message", "blocked")
    expect(await sessionsAccessMark(phone.scope)).not.toBe(before)
  })

  it("sends a turn once", async () => {
    await sendTurn(phone.scope, "session_1", "hello")
    await sendTurn(phone.scope, "session_1", "hello")

    expect(made("send_message")).toHaveLength(1)
  })
})

describe("a session whose context was compacted", () => {
  const channelOf = () => deviceChannel(ctx.vaultId, phone.tokenId, voiceId)
  const check = (over: object = {}) =>
    checkCompaction(phone.scope, channelOf(), {
      session_id: "session_1",
      lang: "nl",
      handled_locally: false,
      ...over,
    })
  /** As a turn a while later: nothing read the status lately. */
  const later = () => {
    channelOf().statusReadAt = 0
  }
  const compactedAt = (seq: number) => {
    fake.status = {
      state: "working",
      last_compaction: { seq, at: `2026-03-01T00:00:0${seq}Z` },
      last_compaction_note: null,
    }
  }

  beforeEach(async () => {
    await addService()
    await allow(...ALL)
  })

  it("gets the call's rules and skills again, once per compaction", async () => {
    const { id } = await createSkill(ctx, {
      name: "voice-manners",
      description: "How to talk.",
      body: "Be kind.",
      tools: [],
    })
    await writeCallSkills(ctx, [id])
    await startSession(phone.scope, start)
    const task = made("start_session")[0]!.args.task as string
    expect(task).toContain('{"ref":"skill:voice-manners"}')

    fake.status = { state: "working", last_compaction: null }
    await sessionView(phone.scope, "session_1")
    expect(takeRules(channelOf())).toBeNull()

    // The phone's own look is enough to notice it.
    compactedAt(3)
    await sessionView(phone.scope, "session_1")
    const rules = takeRules(channelOf())!
    expect(rules).toContain("Your context was compacted")
    expect(rules).toContain('{"ref":"skill:voice-manners"}')
    // What the call was started with still counts.
    expect(rules).toContain("at most one tone tag")
    expect(rules).toContain('search "iphone"')
    expect(rules).toContain("Language: en")
    expect(rules).not.toContain("Start now")
    expect(rules.slice(rules.indexOf("Voice id:"))).toBe(
      task.slice(task.indexOf("Voice id:")),
    )

    await sessionView(phone.scope, "session_1")
    compactedAt(2)
    await sessionView(phone.scope, "session_1")
    expect(takeRules(channelOf())).toBeNull()
    compactedAt(4)
    await sessionView(phone.scope, "session_1")
    expect(takeRules(channelOf())).not.toBeNull()
  })

  it("is looked at as a turn arrives, not on every one", async () => {
    compactedAt(3)
    // Two at once wait for the one look.
    await Promise.all([check(), check()])
    await check()
    expect(made("session_status")).toHaveLength(1)
    // PCP forgot this call's start: the rules any app can follow.
    const rules = takeRules(channelOf())!
    expect(rules).toContain("Language: nl")
    expect(rules).toContain(voiceId)

    later()
    await check({ handled_locally: true })
    expect(made("session_status")).toHaveLength(1)
    await check()
    expect(made("session_status")).toHaveLength(2)
    expect(takeRules(channelOf())).toBeNull()
  })

  it("keeps no turn waiting for a session that was idle and got nothing since", async () => {
    const seen = async (state: string) => {
      fake.status = { state, last_compaction: null }
      await sessionView(phone.scope, "session_1")
      later()
    }
    /** Whether the turn went on before the look was answered. */
    const waited = async () => {
      await check()
      const waits = channelOf().statusCheck === null
      await channelOf().statusCheck
      return waits
    }
    await check()

    await seen("waiting")
    expect(channelOf().settled).toBe(true)
    expect(await waited()).toBe(false)

    // It went to work: a turn reached it, or it called in.
    channelOf().settled = true
    speakerChannel(ctx.vaultId, "session-token", voiceId)
    later()
    expect(await waited()).toBe(true)

    await seen("working")
    expect(await waited()).toBe(true)
  })

  it("is never a request to the owner, nor a reason for a turn to fail", async () => {
    compactedAt(3)
    await setToolAccess(ctx, phone.tokenId, serverId, "session_status", "ask")
    await check()
    expect(made("session_status")).toHaveLength(0)
    expect(await db().permissionRequest.count()).toBe(0)

    await setToolAccess(
      ctx,
      phone.tokenId,
      serverId,
      "session_status",
      "allowed",
    )
    await fake.close()
    later()
    await expect(check()).resolves.toBeUndefined()
    expect(takeRules(channelOf())).toBeNull()
  })

  it("is not asked about again where the service cannot say", async () => {
    await check()
    expect(made("session_status")).toHaveLength(1)
    expect(channelOf().statusReadAt).toBe(Number.POSITIVE_INFINITY)
  })
})

describe("what a session is doing", () => {
  beforeEach(async () => {
    await addService()
    await allow(...ALL)
    fake.status = {
      state: "needs_answer",
      recent: [{ tool: "Bash" }, { tools: ["Read", "Bash"] }],
      messages: [{ seq: 2, at: "2026-01-01T00:00:00Z", text: "Which?\u200b" }],
      pending_question: {
        request_id: "q1",
        questions: [
          {
            question: "Which day?",
            multi_select: false,
            options: [{ label: "Monday", description: "soon" }],
          },
        ],
      },
      pending_permission: {
        request_id: "p1",
        tool: "Bash",
        input: '{"command":"ls"}',
      },
    }
  })

  it("maps it for the phone", async () => {
    expect(await sessionView(phone.scope, "session_1")).toMatchObject({
      state: "needs_answer",
      title: "Call",
      tools: ["Bash", "Read"],
      messages: [{ seq: 2, text: "Which?" }],
      question: {
        id: "q1",
        items: [
          {
            question: "Which day?",
            multiple: false,
            options: [{ label: "Monday", detail: "soon" }],
          },
        ],
      },
      permission: { id: "p1", tool: "Bash" },
    })
    expect((await recentRepos(phone.scope)).repos.map((r) => r.repo)).toEqual([
      "ada/new",
      "ada/old",
    ])
  })

  it("answers its question, and its permission prompt only as the owner allows", async () => {
    await answerQuestion(phone.scope, "session_1", {
      question_id: "q1",
      answers: [{ labels: ["Monday"], text: null }],
    })
    expect(made("answer_question")[0]!.args).toEqual({
      session_id: "session_1",
      request_id: "q1",
      answers: [{ question: "Which day?", choices: ["Monday"] }],
    })

    const stale = await failure(
      answerQuestion(phone.scope, "session_1", {
        question_id: "q0",
        answers: [{ labels: [], text: "x" }],
      }),
    )
    expect(stale.code).toBe("conflict")

    const asked = await failure(
      answerPermissionPrompt(phone.scope, "session_1", {
        permission_id: "p1",
        allow: true,
      }),
    )
    expect(asked.code).toBe("needs_owner")
    expect(made("answer_permission")).toHaveLength(0)

    await decidePermission(ctx, requestOf(asked), "allow_once", {
      publicUrl: "https://alice.pcp.gg",
    })
    // The owner's yes ran it; the session no longer waits.
    fake.status = { state: "working" }
    await answerPermissionPrompt(phone.scope, "session_1", {
      permission_id: "p1",
      allow: true,
    })
    expect(made("answer_permission")).toHaveLength(1)
    expect(made("answer_permission")[0]!.args).toMatchObject({
      decision: "allow",
      expected_input: '{"command":"ls"}',
    })
  })
  it("answers a prompt once when the owner allows it for good", async () => {
    const answer = () =>
      answerPermissionPrompt(phone.scope, "session_1", {
        permission_id: "p1",
        allow: true,
      })
    const asked = await failure(answer())
    await decidePermission(ctx, requestOf(asked), "always", {
      publicUrl: "https://alice.pcp.gg",
    })
    // The service has not taken the prompt down yet.
    await answer()
    await answer()

    expect(made("answer_permission")).toHaveLength(1)
  })
})
