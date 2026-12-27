import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { readAgentConfig, writeAgentConfig } from "./agent/config"
import { createApiToken, resolveApiToken } from "./api-tokens"
import { readBrowserRegion, saveBrowserRegion } from "./browser/region"
import { readDuplicateCalls, setDuplicateCallDefault } from "./calls/config"
import { readVisionConfig, writeVisionConfig } from "./capabilities/vision"
import type { VaultContext } from "./context"
import { db } from "./db"
import { saveDdnsConfig } from "./network/ddns"
import {
  readEmbeddingsConfig,
  writeEmbeddingsConfig,
} from "./embeddings/config"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import {
  approveByAgent,
  decidePermission,
  getPermissionView,
} from "./permissions"
import { createSecret } from "./secrets"
import { resolveSecretRef } from "./secret-refs"
import { setSecretAnywhere } from "./secret-scope"
import { secretUses } from "./secret-uses"
import {
  checkSettingValue,
  SETTINGS_CHANGE_KEYS,
  settingsField,
} from "./settings-changes"
import { entryCall } from "./test-handles"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"
import { readVoiceProviders } from "./voice/config"
import { readWebSearchConfig, writeWebSearchConfig } from "./websearch/config"

// An assistant's proposal of the owner's settings (#264):
// propose_settings_change, as it meets it through execute_write, and
// get_settings. It always asks, shows each setting before and after, takes
// the owner's edits beside the approval, writes only what they saved while
// the settings are as they were, and never reaches what is the owner's
// alone.

// Saving the browser's region closes the browser: none runs in a test.
vi.mock("./browser/owner", () => ({
  saveRegion: async (
    ctx: VaultContext,
    input: { timeZone: string; locale: string },
  ) => (await import("./browser/region")).saveBrowserRegion(ctx, input),
}))

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let braveKeyId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: braveKeyId } = await createSecret(ctx, {
    name: "Brave key",
    value: "brave-0123456789abcdef",
  }))
  await createSecret(ctx, { name: "Tavily key", value: "tvly-0123456789abcd" })
  await createSecret(ctx, { name: "OpenAI key", value: "sk-0123456789abcdef" })
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

async function connect({ manageEndpoints = false } = {}) {
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
    manageEndpoints,
  })
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
}

async function propose(
  changes: Record<string, unknown>,
  note = "Kevin asked.",
) {
  const result = await client.callTool(
    entryCall("propose_settings_change", { changes, note }),
  )

  return { isError: result.isError === true, text: textOf(result) }
}

async function newest() {
  const row = await db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })

  return {
    row,
    view: (await getPermissionView(ctx, row.id, { publicUrl: PUBLIC_URL }))!,
  }
}

function decide(
  id: string,
  options: Partial<Parameters<typeof decidePermission>[3]> = {},
  decision: "allow_once" | "decline" | "always" = "allow_once",
) {
  return decidePermission(ctx, id, decision, {
    publicUrl: PUBLIC_URL,
    ...options,
  })
}

async function agent() {
  const { id } = await createSecret(ctx, {
    name: "Agent key",
    value: "sk-agent-0123456789",
  })
  await writeAgentConfig(ctx, {
    provider: "openai",
    model: "gpt-5-mini",
    secretId: id,
    features: {
      reviewRequests: {
        on: false,
        tools: [],
        maxSteps: 6,
        timeoutMs: 300_000,
      },
    },
  })
}

describe("propose_settings_change", () => {
  it("asks the owner with each setting before and after, and writes the AI agent's model, steps and time limit only on their yes", async () => {
    await agent()
    await connect()

    const asked = await propose({
      ai_agent_model: "gpt-5",
      ai_agent_review_steps: 8,
      ai_agent_review_seconds: 600,
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")
    // Nothing is written by asking.
    expect((await readAgentConfig(ctx))!.model).toBe("gpt-5-mini")

    const { row, view } = await newest()

    expect(row.kind).toBe("settings_change")
    expect(view.title).toBe("Change 3 settings?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining('AI agent → Model: "gpt-5-mini" → "gpt-5".'),
        expect.stringContaining(
          "AI agent → Steps per review: 6 steps → 8 steps.",
        ),
        expect.stringContaining(
          "AI agent → Time limit: 300 seconds → 600 seconds.",
        ),
        "Why, in the assistant's words: Kevin asked.",
      ]),
    )
    expect(view.decisions.map((each) => each.value)).toEqual([
      "allow_once",
      "decline",
    ])
    expect(view.settingsChange!.fields.map((field) => field.key)).toEqual([
      "ai_agent_model",
      "ai_agent_review_steps",
      "ai_agent_review_seconds",
    ])

    const saved = await decide(row.id)

    expect(saved.isError).toBeFalsy()
    expect(textOf(saved)).toContain('AI agent → Model "gpt-5"')

    const config = (await readAgentConfig(ctx))!
    expect(config.model).toBe("gpt-5")
    expect(config.features.reviewRequests).toMatchObject({
      on: false,
      maxSteps: 8,
      timeoutMs: 600_000,
    })
  })

  it("is never answered by the AI agent, whatever it recommends", async () => {
    await agent()
    await connect()
    await propose({ repeated_calls_minutes: 60 })
    const { row } = await newest()

    expect(
      await approveByAgent(ctx, row.id, row.argsHash, {
        publicUrl: PUBLIC_URL,
      }),
    ).toBe(false)
    expect((await newest()).row.status).toBe("pending")
    expect((await readDuplicateCalls(ctx)).defaultMinutes).toBeUndefined()
  })

  it("writes the values the owner left on the page, checked, and refuses one out of bounds", async () => {
    await agent()
    await connect()
    await propose({ ai_agent_review_seconds: 600 })
    const { row } = await newest()

    const refused = await decide(row.id, {
      settings: { ai_agent_review_seconds: 5 },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain("from 10 to 900")

    const other = await decide(row.id, {
      settings: { ai_agent_model: "gpt-5" },
    })
    expect(other.isError).toBe(true)
    expect(textOf(other)).toContain("not among the settings")

    await decide(row.id, { settings: { ai_agent_review_seconds: "450" } })
    expect(
      (await readAgentConfig(ctx))!.features.reviewRequests.timeoutMs,
    ).toBe(450_000)
  })

  it("writes nothing once a setting it shows changed since it was asked", async () => {
    await connect()
    await propose({ repeated_calls_minutes: 60 })
    const { row } = await newest()

    await setDuplicateCallDefault(ctx, 10)

    const outcome = await decide(row.id)
    expect(textOf(outcome)).toContain("changed since this was asked")
    expect((await readDuplicateCalls(ctx)).defaultMinutes).toBe(10)
  })

  it("writes nothing on Not now, and never takes a standing answer", async () => {
    await connect()
    await propose({ repeated_calls_minutes: 60 })
    const { row } = await newest()

    await decide(row.id, {}, "decline")
    expect((await readDuplicateCalls(ctx)).defaultMinutes).toBeUndefined()

    await propose({ repeated_calls_minutes: 45 })
    const again = await newest()
    await decide(again.row.id, {}, "always")
    expect((await readDuplicateCalls(ctx)).defaultMinutes).toBe(45)
    // "Always" read as this once: the next proposal asks again.
    const third = await propose({ repeated_calls_minutes: 50 })
    expect(third.text).toContain("Not done yet")
  })

  it("sets the browser's time zone and language, checked, and back to the machine's", async () => {
    await connect()

    const bad = await propose({ browser_time_zone: "Mars/Olympus" })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain("not a time zone PCP knows")

    await propose({
      browser_time_zone: "Europe/Amsterdam",
      browser_language: "nl-NL",
    })
    const { row, view } = await newest()
    expect(view.lines[0]).toContain(
      'Browser → Time zone: the machine\'s own → "Europe/Amsterdam".',
    )
    await decide(row.id)
    expect(await readBrowserRegion(ctx)).toEqual({
      timeZone: "Europe/Amsterdam",
      locale: "nl-NL",
    })

    await propose({ browser_language: null })
    await decide((await newest()).row.id)
    expect((await readBrowserRegion(ctx)).locale).toBeNull()
  })

  it("sets search's embeddings model and what it embeds, never all of them off", async () => {
    await connect()

    const none = await propose({ embeddings_model: "voyage-3.5" })
    expect(none.isError).toBe(true)
    expect(none.text).toContain("Only the owner chooses one")

    await writeEmbeddingsConfig(ctx, {
      provider: "voyage",
      model: "voyage-3.5-lite",
      secretId: braveKeyId,
      embed: { tools: true, skills: false, memories: false },
    })

    const off = await propose({ embeddings_tools: false })
    expect(off.isError).toBe(true)
    expect(off.text).toContain("at least one thing to embed")

    await propose({ embeddings_model: "voyage-3.5", embeddings_skills: true })
    await decide((await newest()).row.id)
    expect(await readEmbeddingsConfig(ctx)).toMatchObject({
      provider: "voyage",
      model: "voyage-3.5",
      secretId: braveKeyId,
      embed: { tools: true, skills: true, memories: false },
    })
  })

  it("sets up web search with a hosted provider and its key by the secret's name, for a token that may list secrets", async () => {
    await connect({ manageEndpoints: true })

    const alone = await propose({ web_search_provider: "brave" })
    expect(alone.isError).toBe(true)
    expect(alone.text).toContain("pass web_search_key too")

    const own = await propose({
      web_search_provider: "searxng",
      web_search_key: "Brave key",
    })
    expect(own.isError).toBe(true)

    const unknown = await propose({
      web_search_provider: "brave",
      web_search_key: "No such key",
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('no text secret called "No such key"')

    await propose({ web_search_provider: "brave", web_search_key: "Brave key" })
    const { row, view } = await newest()
    expect(view.lines[0]).toContain(
      "Web search → Provider: none → Brave Search API.",
    )
    expect(view.lines[1]).toContain(
      'Web search → API key: no key → the secret "Brave key".',
    )
    expect(view.warning).toContain(
      'Saving sends the secret "Brave key" to Brave Search API',
    )
    // Outside the key's scope for web search now (#162): the owner's yes
    // allows it, as the page says, and the setting is then a use of it.
    expect(view.warning).toContain(
      'It also allows "Brave key" for Web search, which it is not allowed for now.',
    )
    expect(view.settingsChange!.secrets).toEqual([
      "Brave key",
      "OpenAI key",
      "Tavily key",
    ])
    // Nothing of a value anywhere on the request.
    expect(JSON.stringify(view)).not.toContain("brave-0123456789abcdef")

    await decide(row.id)
    expect(await readWebSearchConfig(ctx)).toEqual({
      provider: "brave",
      secretId: braveKeyId,
    })
    expect(
      (await secretUses(ctx, [braveKeyId])).get(braveKeyId)!.uses,
    ).toMatchObject([{ name: "Web search", via: "setting" }])

    // A key its scope already covers (here, allowed anywhere) says
    // nothing more.
    const tavily = (await resolveSecretRef(ctx, "Tavily key", {
      kind: "setting",
    }))!
    await setSecretAnywhere(ctx, tavily.id, true)
    const inScope = await propose({
      web_search_provider: "tavily",
      web_search_key: "Tavily key",
    })
    expect(inScope.isError, inScope.text).toBe(false)
    expect((await newest()).view.warning).not.toContain("also allows")

    // Another provider never takes the key it had.
    const switched = await propose({ web_search_provider: "tavily" })
    expect(switched.isError).toBe(true)
    expect(switched.text).toContain("pass web_search_key too")
  })

  it("keeps a search the owner runs at their own address, changing only its key", async () => {
    await writeWebSearchConfig(ctx, {
      provider: "searxng",
      secretId: null,
      url: "https://search.home.example",
    })
    await connect({ manageEndpoints: true })

    await propose({ web_search_key: "Brave key" })
    await decide((await newest()).row.id)
    expect(await readWebSearchConfig(ctx)).toEqual({
      provider: "searxng",
      secretId: braveKeyId,
      url: "https://search.home.example",
    })
  })

  it("never lets a token that cannot list secrets name one, and reads keys to it only as set", async () => {
    await writeWebSearchConfig(ctx, { provider: "brave", secretId: braveKeyId })
    await connect()

    const named = await propose({ web_search_key: "Tavily key" })
    expect(named.isError).toBe(true)
    expect(named.text).toContain("Only a token that may manage API endpoints")

    const read = await client.callTool(entryCall("get_settings", {}))
    const key = (
      read.structuredContent as {
        settings: Array<{ key: string; value: unknown; proposable: boolean }>
      }
    ).settings.find((setting) => setting.key === "web_search_key")!
    expect(key).toMatchObject({ value: "set", proposable: false })
    expect(textOf(read)).not.toContain("Brave key")
  })

  it("sets the image model at a preset provider with its key, and keeps a custom address the owner typed", async () => {
    await connect({ manageEndpoints: true })

    await propose({
      image_model_provider: "openai",
      image_model: "gpt-5-mini",
      image_model_key: "OpenAI key",
    })
    await decide((await newest()).row.id)
    expect(await readVisionConfig(ctx)).toMatchObject({
      provider: "openai",
      model: "gpt-5-mini",
    })

    await writeVisionConfig(ctx, {
      provider: "custom",
      url: "http://192.168.1.20:8000/v1",
      model: "llava",
      secretId: null,
    })
    const custom = await propose({ image_model_provider: "custom" })
    expect(custom.isError).toBe(true)

    await propose({ image_model: "qwen2.5-vl" })
    await decide((await newest()).row.id)
    expect(await readVisionConfig(ctx)).toEqual({
      provider: "custom",
      url: "http://192.168.1.20:8000/v1",
      model: "qwen2.5-vl",
      secretId: null,
    })
  })

  it("refuses the AI agent's settings until the owner set it up, and anything not in the list", async () => {
    await connect()

    const none = await propose({ ai_agent_model: "gpt-5" })
    expect(none.isError).toBe(true)
    expect(none.text).toContain("Only the owner sets it up")

    // The agent's switch, connection and tools are not arguments at all.
    for (const key of [
      "ai_agent_on",
      "ai_agent_provider",
      "ai_agent_url",
      "ai_agent_tools",
      "public_url",
      "pacing",
      "persistent_sites",
    ]) {
      const refused = await propose({ [key]: true })
      expect(refused.isError, key).toBe(true)
    }

    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("answers unchanged and asks nothing when the settings are already so", async () => {
    await saveBrowserRegion(ctx, { timeZone: "Europe/Amsterdam", locale: "" })
    await connect()

    const same = await propose({ browser_time_zone: "Europe/Amsterdam" })
    expect(same.isError).toBe(false)
    expect(same.text).toContain("already so")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("refuses a note that is empty, on several lines or holds a hidden character", async () => {
    await connect()

    for (const note of ["", "one\ntwo", "zero\u200bwidth"]) {
      const refused = await propose({ repeated_calls_minutes: 60 }, note)
      expect(refused.isError, JSON.stringify(note)).toBe(true)
    }
  })
})

describe("get_settings", () => {
  it("reads every setting an assistant may propose, with what is the owner's alone", async () => {
    await agent()
    await connect({ manageEndpoints: true })

    const read = await client.callTool(entryCall("get_settings", {}))
    const value = read.structuredContent as {
      settings: Array<{ key: string; value: unknown; proposable: boolean }>
      owner_only: string[]
    }

    expect(value.settings.map((setting) => setting.key)).toEqual([
      ...SETTINGS_CHANGE_KEYS,
    ])
    expect(
      value.settings.find((setting) => setting.key === "ai_agent_model"),
    ).toMatchObject({ value: "gpt-5-mini", proposable: true })
    expect(
      value.settings.find((setting) => setting.key === "embeddings_model"),
    ).toMatchObject({ value: null, proposable: false })
    expect(value.owner_only.join(" ")).toContain("persistent profile")
    expect(textOf(read)).not.toContain("sk-agent-0123456789")
  })
})

describe("PCP Voice, the owner's alone", () => {
  it("is named as such, and no proposal reaches it", async () => {
    await connect({ manageEndpoints: true })
    const read = await client.callTool(entryCall("get_settings", {}))
    const value = read.structuredContent as {
      settings: Array<{ key: string }>
      owner_only: string[]
    }
    expect(value.owner_only.join(" ")).toContain("PCP Voice's providers")
    expect(value.settings.some(({ key }) => /voice/.test(key))).toBe(false)

    for (const change of [
      { voice: "elevenlabs" },
      { voice_provider: "elevenlabs" },
      { voice_key: "OpenAI key" },
    ]) {
      expect((await propose(change)).isError, JSON.stringify(change)).toBe(true)
    }
    expect(await readVoiceProviders(ctx)).toEqual([])
  })
})

describe("dynamic DNS, the owner's alone", () => {
  it("is found by search, read with its page, and never proposed", async () => {
    await connect({ manageEndpoints: true })
    const search = async () =>
      textOf(
        await client.callTool({
          name: "search",
          arguments: { query: "DDNS" },
        }),
      )
    const page = "/settings#ddns"

    expect(await search()).toMatch(/can set up: Dynamic DNS/)
    expect(await search()).toContain(page)

    await saveDdnsConfig({
      provider: "porkbun",
      zone: "example.com",
      record: "home",
      apiKey: "pk1_hidden",
      secretApiKey: "sk1_hidden",
    })

    // Set up: search leads to the tool that reads it.
    expect(await search()).not.toMatch(/can set up: Dynamic DNS/)
    expect(await search()).toContain("get_settings")

    const read = await client.callTool(entryCall("get_settings", {}))
    const { dynamic_dns } = read.structuredContent as {
      dynamic_dns: Record<string, string>
    }

    expect(dynamic_dns).toMatchObject({
      state: "waiting",
      service: "Porkbun",
      name: "home.example.com",
    })
    expect(dynamic_dns.page).toContain(page)
    expect(JSON.stringify(read)).not.toMatch(/pk1_hidden|sk1_hidden/)

    const refused = await client.callTool(
      entryCall("propose_settings_change", {
        changes: { dynamic_dns: "off" },
        note: "Turn it off.",
      }),
    )
    expect(refused.isError).toBe(true)
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("checkSettingValue", () => {
  it("holds every field to its type and bounds", () => {
    for (const key of SETTINGS_CHANGE_KEYS) {
      const field = settingsField(key)

      if (!field.nullable) {
        expect(() => checkSettingValue(key, null), key).toThrow()
      }
    }

    expect(checkSettingValue("repeated_calls_minutes", 1)).toBe(1)
    expect(() => checkSettingValue("repeated_calls_minutes", 0)).toThrow()
    expect(() => checkSettingValue("repeated_calls_minutes", 1.5)).toThrow()
    expect(() => checkSettingValue("ai_agent_model", "a\nb")).toThrow()
    expect(() => checkSettingValue("ai_agent_model", "a\u202eb")).toThrow()
    expect(() => checkSettingValue("embeddings_tools", "yes")).toThrow()
    expect(() => checkSettingValue("web_search_provider", "searxng")).toThrow()
    expect(checkSettingValue("browser_language", "  ")).toBeNull()
  })
})
