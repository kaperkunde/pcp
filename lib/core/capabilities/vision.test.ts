import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { startFakeLlm } from "../agent/fake-llm"
import type { VaultContext } from "../context"
import { createSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { imageVisionProvider } from "../upstream"
import { setupVault } from "../vault"
import {
  checkVisionConnection,
  describeWithModel,
  readVisionConfig,
  VisionError,
  writeVisionConfig,
  type VisionConfig,
} from "./vision"
import { setSetting } from "../settings"

// describe_image's own vision model: its setting, and one request to a fake
// OpenAI-compatible server, checked for what PCP sends and what it repeats.

const KEY = "sk-vision-0123456789abcdef"
const PNG = Buffer.from("not really a png, but its bytes")

let cleanup: () => Promise<void>
let ctx: VaultContext
let secretId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: secretId } = await createSecret(ctx, {
    name: "vision-key",
    value: KEY,
  }))
})

afterEach(async () => {
  await cleanup()
})

function custom(url: string, id: string | null = secretId): VisionConfig {
  return { provider: "custom", url, model: "vision-test", secretId: id }
}

describe("the setting", () => {
  it("round-trips, and reads as none when removed or garbled", async () => {
    expect(await readVisionConfig(ctx)).toBeNull()

    await writeVisionConfig(ctx, custom("https://llm.example.com/v1"))
    expect(await readVisionConfig(ctx)).toEqual(
      custom("https://llm.example.com/v1"),
    )

    await writeVisionConfig(ctx, null)
    expect(await readVisionConfig(ctx)).toBeNull()

    await setSetting(ctx, "imageVision", '{"provider":"nope"}')
    expect(await readVisionConfig(ctx)).toBeNull()
  })

  it("checks the connection as the AI agent's is: a model, a text secret of the vault, an http(s) address", async () => {
    await expect(
      checkVisionConnection(ctx, {
        provider: "openai",
        model: "gpt-5-mini",
        secretId: null,
      }),
    ).rejects.toThrow(/secret/)
    await expect(
      checkVisionConnection(ctx, { ...custom("ftp://x"), model: "m" }),
    ).rejects.toThrow(/http/)
    await expect(
      checkVisionConnection(ctx, {
        ...custom("https://x.example.com/v1"),
        model: " ",
      }),
    ).rejects.toThrow(/model/)
    await expect(
      checkVisionConnection(ctx, {
        provider: "openai",
        model: "gpt-5-mini",
        secretId: "not-a-secret",
      }),
    ).rejects.toThrow(/secrets/)
    await expect(
      checkVisionConnection(ctx, {
        provider: "openai",
        model: "gpt-5-mini",
        secretId,
      }),
    ).resolves.toMatchObject({ provider: "openai" })
  })
})

describe("the provider", () => {
  it("sends a preset to its own public address only", async () => {
    const endpoint = await imageVisionProvider(ctx, {
      provider: "openai",
      model: "gpt-5-mini",
      secretId,
    })

    expect(endpoint.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(endpoint.headers).toEqual({ Authorization: `Bearer ${KEY}` })
    expect(endpoint.sendOptions).toEqual({ publicOnly: true })
  })

  it("lets an address the owner typed be on their own network, never PCP's own", async () => {
    const endpoint = await imageVisionProvider(
      ctx,
      custom("http://192.168.1.20:11434/v1"),
    )

    expect(endpoint.sendOptions.publicOnly).toBe(true)
    expect(endpoint.sendOptions.addressCheck?.("192.168.1.20", 11434)).toBe(
      true,
    )
    expect(endpoint.sendOptions.addressCheck?.("127.0.0.1", 3000)).toBe(false)
  })

  it("says the key is gone, never its words, when the secret is not there", async () => {
    await expect(
      imageVisionProvider(ctx, custom("https://x.example.com/v1", "gone")),
    ).rejects.toMatchObject({ reason: "key_gone" })
  })
})

describe("one question about a picture", () => {
  it("sends the picture as a data URL beside the question, with the key, and answers the text", async () => {
    const fake = await startFakeLlm(() => ({ content: "  A red kite.  " }))

    try {
      const endpoint = await imageVisionProvider(ctx, custom(fake.url))
      const text = await describeWithModel(
        { ...endpoint, sendOptions: {} },
        { bytes: PNG, mediaType: "image/png" },
        "What is in the sky?",
        AbortSignal.timeout(5_000),
      )

      expect(text).toBe("A red kite.")
      const [request] = fake.requests
      expect(request!.headers.authorization).toBe(`Bearer ${KEY}`)
      expect(request!.body.model).toBe("vision-test")
      expect(request!.body.messages).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "What is in the sky?" },
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${PNG.toString("base64")}`,
              },
            },
          ],
        },
      ])
      expect(request!.body.tools).toBeUndefined()
    } finally {
      await fake.close()
    }
  })

  it("fails with a fixed reason, never the provider's words or the key", async () => {
    const fake = await startFakeLlm(() => ({
      status: 401,
      body: `{"error":"bad key ${KEY}"}`,
    }))

    try {
      const endpoint = {
        ...(await imageVisionProvider(ctx, custom(fake.url))),
        sendOptions: {},
      }
      const error = await describeWithModel(
        endpoint,
        { bytes: PNG, mediaType: "image/png" },
        "?",
        AbortSignal.timeout(5_000),
      ).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(VisionError)
      expect((error as VisionError).message).toMatch(
        /refused the key \(HTTP 401\)/,
      )
      expect((error as VisionError).message).not.toContain(KEY)
    } finally {
      await fake.close()
    }
  })

  it("fails an answer with no text, an unreachable address, a file that is no picture and a picture too large", async () => {
    const fake = await startFakeLlm(() => ({ content: "  " }))

    try {
      const endpoint = {
        ...(await imageVisionProvider(ctx, custom(fake.url))),
        sendOptions: {},
      }
      const ask = (bytes: Uint8Array, mediaType: string, url = endpoint) =>
        describeWithModel(
          url,
          { bytes, mediaType },
          "?",
          AbortSignal.timeout(5_000),
        )

      await expect(ask(PNG, "image/png")).rejects.toMatchObject({
        reason: "bad_answer",
      })
      await expect(ask(PNG, "image/svg+xml")).rejects.toMatchObject({
        reason: "not_a_picture",
      })
      await expect(
        ask(new Uint8Array(13 * 1024 * 1024), "image/png"),
      ).rejects.toMatchObject({ reason: "too_large" })
      await expect(
        ask(PNG, "image/png", {
          ...endpoint,
          url: "http://127.0.0.1:9/v1/chat/completions",
        }),
      ).rejects.toMatchObject({ reason: "unreachable" })
    } finally {
      await fake.close()
    }
  })
})
