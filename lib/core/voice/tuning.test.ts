import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import { db } from "../db"
import { setSetting } from "../settings"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { deviceChannel, forgetChannels, speak } from "./channel"
import { deleteConversations } from "./delete"
import { type FakePhone, signInPhone } from "./fake-phone"
import { newTurnId } from "./ids"
import {
  changeLineBars,
  chooseLineModel,
  readLineSettings,
} from "./line-config"
import {
  addMeasurements,
  deleteMeasured,
  measured,
  noteAnswer,
  pruneMeasured,
} from "./measure"
import { callVoiceSettingsTool } from "./settings-server"
import {
  announceTuning,
  changeTuning,
  readTuning,
  setMeasuring,
} from "./tuning"
import {
  forgetTuned,
  fromShown,
  PCP_TUNING,
  toShown,
  tunedNow,
} from "./tuning-values"

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const turnsRoute =
  await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route")
const saysRoute =
  await import("@/app/api/voice/v1/conversations/[voice_id]/says/[say_id]/route")
const measureRoute =
  await import("@/app/api/voice/v1/conversations/[voice_id]/measurements/route")
const tuningRoute = await import("@/app/api/voice/v1/tuning/route")
const helloRoute = await import("@/app/api/voice/v1/hello/route")

const API = "https://alice.pcp.gg/api/voice/v1"
const VOICE = `vc_${"c".repeat(26)}`
const PAUSE = {
  name: "test_pause",
  label: "A pause",
  help: "Longer waits more.",
  unit: "s" as const,
  default: 1,
  min: 0.5,
  max: 3,
}

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone

beforeEach(async () => {
  forgetChannels()
  forgetTuned()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx)
})

afterEach(async () => {
  // What is still being written is, before the database goes.
  await measured(ctx)
  forgetChannels()
  await cleanup()
})

type Route = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>

async function send(
  route: Route,
  method: string,
  body?: object,
  params: Record<string, string> = { voice_id: VOICE },
) {
  const answer = await route(
    new Request(`${API}/x`, {
      method,
      headers: phone.headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: Promise.resolve(params) },
  )
  const text = await answer.text()
  return { status: answer.status, value: text ? JSON.parse(text) : null }
}

const channel = () => deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
const say = (n: number, over: object = {}) =>
  send(turnsRoute.POST, "POST", {
    turn_id: newTurnId(),
    n,
    at: new Date().toISOString(),
    lang: "en",
    heard: "When does the parcel come?",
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
const line = (text: string) =>
  speak(channel(), {
    kind: "speak",
    text,
    lang: null,
    status: null,
    options: null,
    interrupt: false,
  })

describe("the values", () => {
  it("have a default in their range, and a name of their own", () => {
    const names = PCP_TUNING.map(({ name }) => name)
    expect(new Set(names).size).toBe(names.length)
    for (const def of PCP_TUNING) {
      expect(def.default, def.name).toBeGreaterThanOrEqual(def.min)
      expect(def.default, def.name).toBeLessThanOrEqual(def.max)
      expect(fromShown(def, toShown(def, def.default))).toBe(def.default)
    }
  })

  it("are set, counted at once, and taken back, with what they were", async () => {
    await changeTuning(ctx, { kept_line_ms: 6_000 }, "assistant")
    expect(tunedNow(ctx.vaultId).keptLineMs).toBe(6_000)
    await changeTuning(ctx, { kept_line_ms: null }, "owner")
    expect(tunedNow(ctx.vaultId).keptLineMs).toBe(10_000)
    expect((await readTuning(ctx)).changes).toMatchObject([
      { name: "kept_line_ms", from: 6_000, to: null, by: "owner" },
      { name: "kept_line_ms", from: null, to: 6_000, by: "assistant" },
    ])
  })

  it("stay as they are where one is unknown or out of range", async () => {
    const wrongs: Array<Record<string, number>> = [
      { nothing: 1 },
      { phone_bar: 0.2 },
    ]
    for (const wrong of wrongs) {
      await expect(
        changeTuning(ctx, { fallback_ms: 3_000, ...wrong }, "owner"),
      ).rejects.toThrow()
    }
    expect((await readTuning(ctx)).changes).toEqual([])
    expect(tunedNow(ctx.vaultId).fallbackMs).toBe(2_000)
  })

  it("follow a later default where the owner typed the one there was", async () => {
    await changeTuning(ctx, { fallback_ms: 2_000 }, "owner")
    expect((await readTuning(ctx)).changes).toEqual([])
  })

  it("take over the bars set before they were here, through any change", async () => {
    await setSetting(
      ctx,
      "voiceLines",
      JSON.stringify({ check: null, phoneBar: 0.9, modelBar: 0.8 }),
    )
    await chooseLineModel(ctx, { gatewayId: "", model: "" })
    expect(await readLineSettings(ctx)).toMatchObject({
      phoneBar: 0.9,
      modelBar: 0.8,
    })
    await changeLineBars(ctx, { phoneBar: 0.95 }, "owner")
    expect(await readLineSettings(ctx)).toMatchObject({ phoneBar: 0.95 })
  })

  it("include the phone's, which is told what was set of them", async () => {
    const put = (values: object[]) =>
      send(tuningRoute.PUT, "PUT", { values }, {})
    expect((await put([{ ...PAUSE, default: 9 }])).status).toBe(400)
    expect((await put([PAUSE, { ...PAUSE, name: "phone_bar" }])).value).toEqual(
      { measure: false, values: {} },
    )
    const { values } = await readTuning(ctx)
    expect(values.filter(({ of }) => of === "phone")).toEqual([
      { ...PAUSE, of: "phone", value: 1 },
    ])

    await changeTuning(ctx, { test_pause: 0.7, fallback_ms: 3_000 }, "owner")
    const hello = (await send(helloRoute.GET, "GET", undefined, {})).value
    expect(hello.tuning).toEqual({
      measure: false,
      values: { test_pause: 0.7 },
    })
    expect(hello.limits.fallback_s).toBe(3)

    // An app without it goes without; one that has it again finds it set.
    await announceTuning(ctx, { values: [] })
    expect((await readTuning(ctx)).phone).toEqual({})
    expect((await put([PAUSE])).value.values).toEqual({ test_pause: 0.7 })
  })

  it("are listed and changed by an assistant, one at a time", async () => {
    const run = (tool: string, args: object) =>
      callVoiceSettingsTool(
        ctx,
        { slug: "pcp-voice" },
        tool,
        args as Record<string, unknown>,
        { publicUrl: "https://alice.pcp.gg" },
      )
    expect(
      (await run("change_call_tuning", { name: "fallback_ms", value: 2_500 }))
        .structuredContent,
    ).toEqual({
      name: "fallback_ms",
      before: 2_000,
      after: 2_500,
      default: 2_000,
    })
    expect(
      (await run("change_call_tuning", { name: "fallback_ms", value: 1 }))
        .isError,
    ).toBe(true)
    expect((await run("list_call_tuning", {})).structuredContent).toMatchObject(
      {
        measuring: false,
        changes: [{ to: 2_500, by: "assistant" }],
        all: { turns: 0 },
        days: [],
      },
    )
  })
})

describe("measuring", () => {
  it("keeps nothing until the owner turns it on", async () => {
    await say(1)
    const sent = { turns: [{ n: 1, wait_ms: 1_200 }] }
    expect((await send(measureRoute.POST, "POST", sent)).value).toEqual({
      kept: 0,
    })
    expect((await measured(ctx)).all.turns).toBe(0)

    await setMeasuring(ctx, true)
    expect((await send(measureRoute.POST, "POST", sent)).value).toEqual({
      kept: 1,
    })
    await setMeasuring(ctx, false)
    await send(measureRoute.POST, "POST", { turns: [{ n: 2, wait_ms: 1 }] })
    expect((await measured(ctx)).all.turns).toBe(1)
  })

  it("times the answer by itself, and adds what the phone knows", async () => {
    await setMeasuring(ctx, true)
    await say(1)
    const { sayId } = line("On Tuesday.")
    noteAnswer(ctx, channel(), sayId)
    await send(
      saysRoute.POST,
      "POST",
      { state: "started", spoken_chars: 0, at: new Date().toISOString() },
      { voice_id: VOICE, say_id: sayId },
    )
    await measured(ctx)
    for (const facts of [
      { wait_ms: 1_800, ended_by: "model", cut_off: false },
      { cut_off: true, signals: ["repeated"], values: { test_pause: 0.7 } },
    ]) {
      await send(measureRoute.POST, "POST", { turns: [{ n: 1, ...facts }] })
    }

    const { all, days } = await measured(ctx)
    expect(all).toMatchObject({
      turns: 1,
      wait_ms: { middle: 1_800, slow: 1_800 },
      cut_off: 1,
      ended_by: { model: 1 },
      signals: { repeated: 1 },
    })
    expect(all.answer_ms).not.toBeNull()
    expect(all.sound_ms).not.toBeNull()
    expect(days).toHaveLength(1)
  })

  it("times the answer from the question, not from a nod after it", async () => {
    await setMeasuring(ctx, true)
    await say(1)
    await say(2, {
      heard: "Just now.",
      waiting: { verdict: "keep", certainty: 0.97 },
    })
    expect(channel().measuring).toMatchObject({ n: 1 })
  })

  it("says who decided about an answer that waited", async () => {
    await setMeasuring(ctx, true)
    await say(1)
    line("On Tuesday.")
    await say(2, {
      heard: "Just now.",
      waiting: { verdict: "keep", certainty: 0.97, ms: 80 },
    })
    await say(3, {
      heard: "And what about Friday?",
      waiting: { verdict: "drop", certainty: 0.6 },
    })
    await say(4, {
      interrupted: {
        say_id: `say_${"0".repeat(12)}`,
        spoken: "",
        unspoken: "",
        dropped: [],
      },
    })
    const { lines } = (await measured(ctx)).all
    expect(lines).toMatchObject([
      { layer: "phone", kept: 1, passed_on: 1, ms: { middle: 80 } },
      { layer: "none", dropped: 1, cut_off: 1 },
    ])
  })

  it("holds no word, and refuses one from the phone", async () => {
    await setMeasuring(ctx, true)
    const bad = await send(measureRoute.POST, "POST", {
      turns: [{ n: 1, ended_by: "They said: hello" }],
    })
    expect(bad.status).toBe(400)
    await send(measureRoute.POST, "POST", {
      turns: [{ n: 1, wait_ms: 5, heard: "the parcel" }],
    })
    const seen = vi.spyOn(JSON, "parse")
    await measured(ctx)
    expect(JSON.stringify(seen.mock.calls)).toContain("wait_ms")
    expect(JSON.stringify(seen.mock.calls)).not.toContain("the parcel")
    seen.mockRestore()
  })

  it("goes with its conversation, with all of it, and with the log", async () => {
    await setMeasuring(ctx, true)
    const other = `vc_${"d".repeat(26)}`
    const fill = async () => {
      for (const voiceId of [VOICE, other]) {
        await addMeasurements(
          ctx,
          deviceChannel(ctx.vaultId, phone.tokenId, voiceId),
          { turns: [{ n: 1, wait_ms: 5 }] },
        )
      }
    }
    await fill()
    await deleteConversations(phone.scope, [
      { voice_id: VOICE, session_id: null },
    ])
    expect((await measured(ctx)).all.turns).toBe(1)
    expect(await deleteMeasured(ctx)).toBe(1)

    await addMeasurements(
      ctx,
      deviceChannel(ctx.vaultId, phone.tokenId, other),
      { turns: [{ n: 1 }, { n: 2 }] },
    )
    await db().voiceTurn.updateMany({
      where: { n: 1 },
      data: { at: new Date(Date.now() - 40 * 86_400_000) },
    })
    expect(await pruneMeasured(30)).toBe(1)
    expect((await measured(ctx)).all.turns).toBe(1)
  })
})
