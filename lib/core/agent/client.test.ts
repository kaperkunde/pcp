import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { db } from "../db"
import { createSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { aiAgentProvider } from "../upstream"
import { setupVault } from "../vault"
import { AgentError, chatModel, readChatAnswer, requestChat } from "./client"
import {
  AGENT_PRESETS,
  chatCompletionsUrl,
  checkAgentConnection,
  checkAgentUrl,
  defaultReviewFeature,
  readAgentConfig,
  writeAgentConfig,
  type AiAgentConfig,
} from "./config"
import { startFakeLlm } from "./fake-llm"

// The AI agent's connection (#237): its settings, and one request to a fake
// OpenAI-compatible server, checked for what PCP sends and what it repeats.

const KEY = "sk-test-0123456789abcdef"

let cleanup: () => Promise<void>
let ctx: VaultContext
let secretId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: secretId } = await createSecret(ctx, { name: "llm-key", value: KEY }))
})

afterEach(async () => {
  await cleanup()
})

function custom(url: string, id: string | null = secretId): AiAgentConfig {
  return {
    provider: "custom",
    url,
    model: "test-model",
    secretId: id,
    features: { reviewRequests: defaultReviewFeature() },
  }
}

describe("settings", () => {
  it("makes a chat-completions address of a base address", () => {
    expect(chatCompletionsUrl("https://api.example.com/v1")).toBe(
      "https://api.example.com/v1/chat/completions",
    )
    expect(chatCompletionsUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1/chat/completions",
    )
    expect(
      chatCompletionsUrl("https://api.example.com/v1/chat/completions"),
    ).toBe("https://api.example.com/v1/chat/completions")
    expect(chatCompletionsUrl(AGENT_PRESETS.anthropic.url)).toBe(
      "https://api.anthropic.com/v1/chat/completions",
    )
  })

  it("refuses an address with a login, another scheme or a query", () => {
    expect(() => checkAgentUrl("ftp://x.example")).toThrow(/http/)
    expect(() => checkAgentUrl("https://u:p@x.example/v1")).toThrow(/secret/)
    expect(() => checkAgentUrl("https://x.example/v1?key=1")).toThrow(/query/)
    expect(checkAgentUrl(" https://x.example/v1/ ")).toBe(
      "https://x.example/v1",
    )
  })

  it("needs a key from the vault's text secrets for a preset, not for a custom address", async () => {
    await expect(
      checkAgentConnection(ctx, {
        provider: "anthropic",
        model: "a-model",
        secretId: null,
      }),
    ).rejects.toThrow(/API key/)
    await expect(
      checkAgentConnection(ctx, {
        provider: "openai",
        model: "a-model",
        secretId: "nope",
      }),
    ).rejects.toThrow(/secrets/)
    expect(
      await checkAgentConnection(ctx, {
        provider: "anthropic",
        url: "https://ignored.example",
        model: " a-model ",
        secretId,
      }),
    ).toEqual({ provider: "anthropic", model: "a-model", secretId })
    expect(
      await checkAgentConnection(ctx, {
        provider: "custom",
        url: "http://192.168.1.20:11434/v1",
        model: "llama",
        secretId: null,
      }),
    ).toMatchObject({ provider: "custom", secretId: null })
  })

  it("keeps the setting sealed, and reads a broken one as none", async () => {
    await writeAgentConfig(ctx, custom("https://llm.example/v1"))
    expect(await readAgentConfig(ctx)).toMatchObject({ model: "test-model" })
    const row = await db().setting.findFirst({
      where: { vaultId: ctx.vaultId, key: "aiAgent" },
    })
    expect(row?.value).not.toContain("test-model")

    await db().setting.update({
      where: { vaultId_key: { vaultId: ctx.vaultId, key: "aiAgent" } },
      data: { value: "{}" },
    })
    expect(await readAgentConfig(ctx)).toBeNull()
  })
})

describe("a request", () => {
  it("sends the key as a bearer token, the model, the tools, no forced tool choice and no temperature", async () => {
    const fake = await startFakeLlm(() => ({ content: "ok" }))

    try {
      const model = chatModel(await aiAgentProvider(ctx, custom(fake.url)))
      const answer = await model.complete(
        [{ role: "user", content: "hello" }],
        [
          {
            type: "function",
            function: {
              name: "submit_review",
              description: "d",
              parameters: { type: "object" },
            },
          },
        ],
        AbortSignal.timeout(5_000),
      )

      expect(answer).toMatchObject({ content: "ok", toolCalls: [] })
      const [sent] = fake.requests
      expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`)
      expect(sent!.body.model).toBe("test-model")
      expect(sent!.body.tool_choice).toBe("auto")
      expect(sent!.body.tools).toHaveLength(1)
      expect(sent!.body.temperature).toBeUndefined()
      expect(sent!.body.stream).toBe(false)
    } finally {
      await fake.close()
    }
  })

  it("says a refusal in PCP's words, never the key or the provider's text", async () => {
    const fake = await startFakeLlm(() => ({
      status: 401,
      body: JSON.stringify({ error: { message: `bad key ${KEY}` } }),
    }))

    try {
      const model = chatModel(await aiAgentProvider(ctx, custom(fake.url)))
      const failure = await model
        .complete(
          [{ role: "user", content: "hi" }],
          [],
          AbortSignal.timeout(5_000),
        )
        .catch((error: unknown) => error)

      expect(failure).toBeInstanceOf(AgentError)
      expect((failure as AgentError).reason).toBe("http")
      expect((failure as AgentError).message).toBe(
        "The agent's API refused the key (HTTP 401).",
      )
      expect(String((failure as Error).message)).not.toContain(KEY)
      expect(String((failure as Error).stack)).not.toContain(KEY)
    } finally {
      await fake.close()
    }
  })

  it("fails as key_gone once its secret is deleted, and as unreachable with nothing listening", async () => {
    await db().secret.delete({ where: { id: secretId } })
    await expect(
      aiAgentProvider(ctx, custom("http://127.0.0.1:9/v1")),
    ).rejects.toMatchObject({ reason: "key_gone" })

    await expect(
      requestChat(
        {
          url: "http://127.0.0.1:9/v1/chat/completions",
          model: "m",
          headers: {},
          sendOptions: {},
        },
        [{ role: "user", content: "hi" }],
        [],
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ reason: "unreachable" })
  })

  it("reaches a preset at a public address only", async () => {
    const endpoint = await aiAgentProvider(ctx, {
      ...custom(""),
      provider: "openai",
      url: undefined,
    })

    expect(endpoint.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(endpoint.sendOptions).toEqual({ publicOnly: true })
  })
})

describe("readChatAnswer", () => {
  it("reads text and tool calls, and refuses what it cannot read", () => {
    expect(
      readChatAnswer(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "f", arguments: '{"a":1}' },
                  },
                ],
              },
            },
          ],
        }),
      ),
    ).toMatchObject({
      content: null,
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "f", arguments: '{"a":1}' },
        },
      ],
    })
    expect(() => readChatAnswer("not json")).toThrow(AgentError)
    expect(() => readChatAnswer("{}")).toThrow(AgentError)
    expect(() =>
      readChatAnswer(
        JSON.stringify({ choices: [{ message: { tool_calls: [{}] } }] }),
      ),
    ).toThrow(AgentError)
  })
})
