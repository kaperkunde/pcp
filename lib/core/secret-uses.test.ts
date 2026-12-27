import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { writeAgentConfig } from "./agent/config"
import { writeVisionConfig } from "./capabilities/vision"
import type { VaultContext } from "./context"
import { writeEmbeddingsConfig } from "./embeddings/config"
import { isPcpError } from "./errors"
import { createSecret, deleteSecret, updateSecret } from "./secrets"
import {
  blockingUses,
  isServerUse,
  listSecretNames,
  secretUses,
  SETTING_USES,
} from "./secret-uses"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"
import { addVoiceProvider, removeVoiceProvider } from "./voice/config"
import { writeWebSearchConfig } from "./websearch/config"

// What uses a secret (#162) counts the owner's settings that send one as a
// provider's key (#264): the AI agent, image understanding, web search and
// search's embeddings. So the Secrets page, list_secrets, a deletion and a
// new value all see them, as they see a server.

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
})

afterEach(async () => {
  await cleanup()
})

async function key(name: string) {
  return (await createSecret(ctx, { name, value: `${name}-0123456789` })).id
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (isPcpError(error)) return error.message
    throw error
  }
  throw new Error("expected a refusal")
}

describe("a setting that sends a secret", () => {
  it("is a use of it, for each setting that names a key", async () => {
    const agent = await key("Agent")
    const vision = await key("Vision")
    const search = await key("Search")
    const embed = await key("Embed")
    const spare = await key("Spare")

    await writeAgentConfig(ctx, {
      provider: "openai",
      model: "gpt-5-mini",
      secretId: agent,
      features: {
        reviewRequests: {
          on: false,
          tools: [],
          maxSteps: 6,
          timeoutMs: 60_000,
        },
      },
    })
    await writeVisionConfig(ctx, {
      provider: "openai",
      model: "gpt-5-mini",
      secretId: vision,
    })
    await writeWebSearchConfig(ctx, { provider: "brave", secretId: search })
    await writeEmbeddingsConfig(ctx, {
      provider: "voyage",
      model: "voyage-3.5-lite",
      secretId: embed,
      embed: { tools: true, skills: false, memories: false },
    })

    const uses = await secretUses(ctx)
    const of = (id: string) => uses.get(id)!.uses

    expect(of(agent)).toEqual([
      {
        id: SETTING_USES.aiAgent.id,
        name: "AI agent",
        slug: "settings/agent",
        kind: "setting",
        via: "setting",
      },
    ])
    expect(of(vision)).toMatchObject([
      { id: "setting:imageVision", name: "Image understanding" },
    ])
    expect(of(search)).toMatchObject([
      { id: "setting:webSearch", name: "Web search" },
    ])
    expect(of(embed)).toMatchObject([
      { id: "setting:embeddings", name: "Search embeddings" },
    ])
    expect(of(spare)).toEqual([])
    // Not a server: no scope row, no alert, names nothing on a server page.
    expect(of(agent).some(isServerUse)).toBe(false)

    // Asked for one secret, only its uses.
    expect([...(await secretUses(ctx, [search])).keys()]).toEqual([search])

    // list_secrets names them as it names a server.
    const listed = await listSecretNames(ctx)
    expect(
      listed.secrets.find((secret) => secret.name === "Search")?.usedBy,
    ).toEqual([
      { name: "Web search", slug: "settings#web-search", kind: "setting" },
    ])
  })

  it("names one secret once per setting, and two settings that share it both", async () => {
    const shared = await key("Shared")

    await writeVisionConfig(ctx, {
      provider: "openai",
      model: "gpt-5-mini",
      secretId: shared,
    })
    await writeAgentConfig(ctx, {
      provider: "openai",
      model: "gpt-5-mini",
      secretId: shared,
      features: {
        reviewRequests: {
          on: false,
          tools: [],
          maxSteps: 6,
          timeoutMs: 60_000,
        },
      },
    })

    expect(
      (await secretUses(ctx, [shared]))
        .get(shared)!
        .uses.map((use) => use.name),
    ).toEqual(["AI agent", "Image understanding"])
  })

  it("is no use when the setting sends no key, or is not set", async () => {
    const unused = await key("Unused")

    // A search the owner runs takes no key; an OpenAI-compatible
    // embeddings address may take none.
    await writeWebSearchConfig(ctx, {
      provider: "searxng",
      secretId: null,
      url: "https://search.example",
    })
    await writeEmbeddingsConfig(ctx, {
      provider: "openai",
      model: "nomic",
      url: "https://embed.example/v1",
      secretId: null,
      embed: { tools: true, skills: false, memories: false },
    })

    expect((await secretUses(ctx, [unused])).get(unused)!.uses).toEqual([])
  })

  it("blocks deleting the secret until the owner changes the setting", async () => {
    const search = await key("Search")
    await writeWebSearchConfig(ctx, { provider: "brave", secretId: search })

    const usage = (await secretUses(ctx, [search])).get(search)
    expect(blockingUses(usage, "text").map((use) => use.name)).toEqual([
      "Web search",
    ])
    expect(await refusal(deleteSecret(ctx, search))).toMatch(
      /used by Web search\. Change those first/,
    )

    await writeWebSearchConfig(ctx, null)
    await deleteSecret(ctx, search)
  })

  it("takes a new value without touching any server's alerts", async () => {
    const search = await key("Search")
    await writeWebSearchConfig(ctx, { provider: "brave", secretId: search })

    await expect(
      updateSecret(ctx, search, { value: "brave-new-0123456789" }),
    ).resolves.toEqual({ kind: "text" })
  })

  it("is one use for each of voice's providers, whose key a deletion waits for", async () => {
    const eleven = await key("Eleven")
    const orq = await key("Orq")
    const { id } = await addVoiceProvider(
      ctx,
      { kind: "elevenlabs", addedBy: "owner" },
      async () => eleven,
    )
    await addVoiceProvider(
      ctx,
      { kind: "orq", addedBy: "owner" },
      async () => orq,
    )

    for (const secret of [eleven, orq]) {
      expect((await secretUses(ctx, [secret])).get(secret)?.uses).toEqual([
        {
          id: "setting:voice",
          name: "Voice",
          slug: "settings/voice",
          kind: "setting",
          via: "setting",
        },
      ])
    }
    expect(await refusal(deleteSecret(ctx, eleven))).toMatch(/used by Voice/)
    await removeVoiceProvider(ctx, id)
    await deleteSecret(ctx, eleven)
  })
})
