import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import { db } from "../db"
import { updateEndpoint } from "../endpoints"
import type { SendInit } from "../openapi/transport"
import { secretUses } from "../secret-uses"
import { createSecret, deleteSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { voiceKeyForDevice } from "../upstream"
import { setupVault } from "../vault"
import {
  addChatGateway,
  changeChatGateway,
  checkChatUrl,
  readChatGateways,
  removeChatGateway,
  renewEndpointGateway,
  requireChatGateway,
} from "./chat-config"
import { chatModels, contextOf, forgetChatModels } from "./chat-models"
import { chatOverview } from "./chat-settings"
import { chatEndpoints, chatTarget } from "./chat-target"
import { signInPhone } from "./fake-phone"
import { callVoiceSettingsTool } from "./settings-server"
import { voiceSetup } from "./setup"
import { speechEndpointFixture } from "./test-speech"

const asked: Array<{ url: string; init: SendInit }> = []
let upstream: (url: URL) => unknown

vi.mock("../openapi/transport", async (original) => ({
  ...(await original<object>()),
  send: async (url: string, init: SendInit) => {
    asked.push({ url, init })
    const answer = upstream(new URL(url))
    return answer === undefined
      ? new Response("down", { status: 503 })
      : Response.json(answer)
  },
}))

const KEY = "sk-chat-abcdefghijklmnop"
let cleanup: () => Promise<void>
let ctx: VaultContext
let secretId: string

beforeEach(async () => {
  asked.length = 0
  upstream = () => undefined
  forgetChatModels()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  secretId = (await createSecret(ctx, { name: "Chat key", value: KEY })).id
})

afterEach(() => cleanup())

describe("the chat gateways", () => {
  it("are kept sealed by ids, with the secret's use, which keeps the secret", async () => {
    const gateway = await addChatGateway(ctx, { kind: "featherless", secretId })
    expect(gateway.name).toBe("Featherless")
    expect(JSON.stringify(await readChatGateways(ctx))).not.toContain(KEY)
    const rows = JSON.stringify(await db().setting.findMany())
    expect(rows).not.toContain("Featherless")

    expect(JSON.stringify([...(await secretUses(ctx, [secretId]))])).toContain(
      "Voice chats",
    )
    await expect(deleteSecret(ctx, secretId)).rejects.toThrow()
    await removeChatGateway(ctx, gateway.id)
    await deleteSecret(ctx, secretId)
  })

  it("have names of their own, and a text secret of this vault", async () => {
    await addChatGateway(ctx, { kind: "orq", secretId })
    const other = await addChatGateway(ctx, {
      kind: "orq",
      name: "Work",
      secretId,
    })
    await expect(
      addChatGateway(ctx, { kind: "orq", name: "work", secretId }),
    ).rejects.toThrow(/called work already/)
    await expect(
      changeChatGateway(ctx, other.id, { name: "orq", defaultModel: "" }),
    ).rejects.toThrow(/Another chat gateway/)
    await expect(
      addChatGateway(ctx, { kind: "orq", name: "x", secretId: "nope" }),
    ).rejects.toThrow()
    await expect(
      addChatGateway(ctx, { kind: "orq", name: "x", secretId: "" }),
    ).rejects.toThrow(/Choose the secret/)
  })

  it("take a public https address only, without the operation", () => {
    expect(checkChatUrl("https://a.example.com/v1/chat/completions/")).toBe(
      "https://a.example.com/v1",
    )
    for (const url of [
      "http://a.example.com/v1",
      "https://192.168.1.4/v1",
      "https://localhost/v1",
      "https://me:pw@a.example.com/v1",
      "a.example.com",
    ]) {
      expect(() => checkChatUrl(url), url).toThrow()
    }
  })

  it("never give a phone their key, one that shares voice keys either", async () => {
    const { id } = await addChatGateway(ctx, { kind: "orq", secretId })
    const { scope } = await signInPhone(ctx, { keys: true })
    await expect(voiceKeyForDevice(scope, id)).rejects.toMatchObject({
      code: "not_found",
    })
    expect(
      JSON.stringify(await voiceSetup(scope, { picksVoice: true })),
    ).not.toContain(id)
  })
})

describe("an API endpoint for chats", () => {
  const AT = "https://speech.example.com/v1"

  it("is offered, used by a press, and asks for another once it moved", async () => {
    await speechEndpointFixture(ctx)
    const { id, secretId: its } = await speechEndpointFixture(ctx, {
      name: "Chat API",
      path: "/chat/completions",
    })
    expect(await chatEndpoints(ctx)).toMatchObject([
      { id, baseUrl: AT, secretId: its },
    ])
    expect((await chatOverview(ctx)).candidates).toMatchObject([
      { id, again: false },
    ])

    const gateway = await addChatGateway(ctx, {
      kind: "endpoint",
      name: "Chat API",
      endpointId: id,
      baseUrl: AT,
      secretId: its,
    })
    const problem = async () =>
      (await chatTarget(ctx, await requireChatGateway(ctx, gateway.id))).problem
    expect(await problem()).toBeNull()
    expect((await chatOverview(ctx)).candidates).toEqual([])

    const baseUrl = "https://elsewhere.example.com/v1"
    await updateEndpoint(ctx, id, {
      name: "Chat API",
      baseUrl,
      specSource: "upload",
      readOnly: false,
      authType: "header",
      authSecretId: its,
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
    })
    expect(await problem()).toMatch(/Use for chats again/)
    expect((await chatOverview(ctx)).candidates).toMatchObject([
      { id, again: true },
    ])
    await renewEndpointGateway(ctx, gateway.id, { baseUrl, secretId: its })
    expect(await problem()).toBeNull()
  })
})

describe("a gateway's models", () => {
  it("are Orq's that the workspace turned on, and can chat", async () => {
    upstream = ({ pathname }) =>
      pathname === "/v2/models"
        ? [
            { refId: "a/chat", enabled: true },
            { refId: "a/off", enabled: false },
            { refId: "a/voice", enabled: true },
          ]
        : {
            data: [
              { id: "a/chat", name: "Chat", context_window: 32_000 },
              { id: "a/off" },
              { id: "a/voice", endpoints: ["audio"] },
            ],
          }
    const gateway = await addChatGateway(ctx, { kind: "orq", secretId })
    expect(await chatModels(ctx, gateway)).toEqual([
      { id: "a/chat", name: "Chat", context: 32_000 },
    ])
    expect(await contextOf(ctx, gateway, "a/chat")).toBe(32_000)
    // Kept: both were one question, and Orq's catalog gets no key.
    expect(asked).toHaveLength(2)
    const catalog = asked.find(({ url }) => url.includes("model-catalog"))!
    expect(JSON.stringify(catalog.init)).not.toContain(KEY)
  })

  it("are not needed: one that does not answer is asked again", async () => {
    const gateway = await addChatGateway(ctx, { kind: "featherless", secretId })
    expect(await contextOf(ctx, gateway, "x")).toBeNull()
    upstream = () => ({
      data: [
        { id: "x", context_length: 8_192 },
        { id: "y", available_on_current_plan: false },
        { id: "bad\nid" },
        "nonsense",
      ],
    })
    expect(await chatModels(ctx, gateway)).toEqual([
      { id: "x", name: "x", context: 8_192 },
    ])
  })
})

describe("an assistant's tools", () => {
  const run = (tool: string, args: Record<string, unknown>) =>
    callVoiceSettingsTool(ctx, { slug: "pcp-voice" }, tool, args, {
      publicUrl: "https://alice.pcp.gg",
    })

  it("list the gateways and models, and change the model one starts with", async () => {
    upstream = () => ({ data: [{ id: "m1", context_length: 4_096 }] })
    const { id } = await addChatGateway(ctx, {
      kind: "openai_compatible",
      name: "Mine",
      baseUrl: "https://a.example.com/v1",
      secretId,
    })
    const listed = await run("list_chat_models", { gateway: "mine" })
    expect(listed.structuredContent).toEqual({
      gateways: [
        {
          id,
          name: "Mine",
          kind: "openai_compatible",
          ready: true,
          problem: null,
          default_model: null,
        },
      ],
      waiting_lines: {
        gateway: null,
        model: null,
        phone_bar: 0.95,
        model_bar: 0.8,
        outcomes: {},
      },
      models: [{ id: "m1", name: "m1", context_tokens: 4_096 }],
      models_problem: null,
    })
    expect(JSON.stringify(listed)).not.toContain(KEY)

    const changed = await run("change_chat_model", { gateway: id, model: "m1" })
    expect(changed.structuredContent).toEqual({
      gateway: { id, name: "Mine" },
      before: null,
      after: "m1",
    })
    await run("change_chat_model", { gateway: id, model: null })
    expect((await requireChatGateway(ctx, id)).defaultModel).toBeUndefined()
  })

  it("change how certain a check has to be, and never who is asked", async () => {
    const changed = await run("change_line_bars", { model_bar: 0.9 })
    expect(changed.structuredContent).toEqual({
      before: { phone_bar: 0.95, model_bar: 0.8 },
      after: { phone_bar: 0.95, model_bar: 0.9 },
    })
    for (const args of [{}, { phone_bar: 0.2 }, { phone_bar: 1, model: "m" }]) {
      const refused = await run("change_line_bars", args)
      expect(refused.isError, JSON.stringify(args)).toBe(true)
    }
  })

  it("take no address, key or name, and say which gateways there are", async () => {
    const { id } = await addChatGateway(ctx, { kind: "orq", secretId })
    for (const more of [{ name: "x" }, { secret: "x" }, { url: "x" }]) {
      const refused = await run("change_chat_model", {
        gateway: id,
        model: "m",
        ...more,
      })
      expect(refused.isError, JSON.stringify(more)).toBe(true)
    }
    const unknown = await run("change_chat_model", {
      gateway: "no",
      model: "m",
    })
    expect(JSON.stringify(unknown.content)).toContain(id)
    expect((await requireChatGateway(ctx, id)).defaultModel).toBeUndefined()

    const failed = await run("list_chat_models", { gateway: id })
    expect(failed.isError).toBeFalsy()
    expect(failed.structuredContent).toMatchObject({
      models: [],
      models_problem: expect.any(String),
    })
  })
})
