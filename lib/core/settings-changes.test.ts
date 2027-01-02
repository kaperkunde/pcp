import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { readAgentConfig, writeAgentConfig } from "./agent/config"
import { createApiToken, resolveApiToken } from "./api-tokens"
import { readBrowserRegion, saveBrowserRegion } from "./browser/region"
import {
  readDuplicateCalls,
  setDuplicateCallDefault,
  setDuplicateCallWindow,
} from "./calls/config"
import { cleanupSchedule, stopCleanup } from "./cleanup/runtime"
import { getCleanupConfig } from "./cleanup/state"
import { getTokenInstructions, saveTokenInstructions } from "./instructions"
import { forgetResourceLimits, getResourceConfig } from "./resources/state"
import { setUpdateFetch } from "./updates/runtime"
import { getUpdateConfig, saveUpdateConfig } from "./updates/state"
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
import { createServer } from "./servers"
import { createSkill, deleteSkill, setTokenSkills } from "./skills"
import { entryCall } from "./test-handles"
import { setToolAccess, setToolAccessShared } from "./tool-access"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"
import { readCallSkills, writeCallSkills } from "./voice/call-skills"
import { readTuning } from "./voice/tuning"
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
  await stopCleanup()
  setUpdateFetch()
  forgetResourceLimits()
  await cleanup()
})

async function connect({ manageEndpoints = false, keepMemories = false } = {}) {
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
    manageEndpoints,
    keepMemories,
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

describe("the machine's upkeep, proposed", () => {
  it("sets the cleanup's schedule and the log's days, says what a shorter log deletes, and reschedules", async () => {
    await connect()
    const asked = await propose({
      cleanup_schedule: "7 3 * * *",
      request_log_days: 30,
    })
    expect(asked.isError, asked.text).toBe(false)
    expect((await getCleanupConfig()).logDays).toBe(90)

    const { row, view } = await newest()
    expect(view.lines.join("\n")).toContain(
      "Cleanup → Schedule: Every hour (7 * * * *) → Once a day, at 03:07 (7 3 * * *).",
    )
    expect(view.lines.join("\n")).toContain("Log kept: 90 days → 30 days.")
    expect(view.warning).toContain("older than 30 days, for good")

    await decide(row.id)
    expect(await getCleanupConfig()).toEqual({ cron: "7 3 * * *", logDays: 30 })
    expect(cleanupSchedule()).toBe("7 3 * * *")
  })

  it("refuses a schedule that leaves more than a day between two cleanups", async () => {
    await connect()

    for (const cron of ["7 3 * * 1", "* * * * * *", "daily"]) {
      expect((await propose({ cleanup_schedule: cron })).isError, cron).toBe(
        true,
      )
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("sets a resource, with what PCP picks now beside it, keeps the others and takes one back", async () => {
    await connect()
    await propose({ resources_browser_idle_minutes: 20 })
    const first = await newest()
    expect(first.view.lines[0]).toMatch(
      /PCP's pick for this machine, \d+ minutes → 20 minutes\./,
    )
    await decide(first.row.id)

    await propose({
      resources_browser_idle_minutes: null,
      resources_api_schema_mb: 2,
    })
    await decide((await newest()).row.id)
    expect(await getResourceConfig()).toMatchObject({
      browserIdleMinutes: null,
      specMb: 2,
      fileMb: null,
    })
  })

  it("refuses resources this machine cannot spare, as the owner's own save does", async () => {
    await connect()
    // Kept results smaller than the largest file.
    const refused = await propose({
      resources_largest_file_mb: 200,
      resources_kept_results_mb: 10,
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("have to hold at least the largest file")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("turns the update check off with a warning, and changes the channel without asking GitHub then", async () => {
    const asked = vi.fn()
    setUpdateFetch(asked as unknown as typeof fetch)
    await saveUpdateConfig({ check: true, channel: "stable" })
    await connect()
    await propose({ update_check: false, update_channel: "develop" })
    const { row, view } = await newest()
    expect(view.warning).toContain("security fixes included")
    expect(view.warning).toContain("may have faults")
    await decide(row.id)
    expect(await getUpdateConfig()).toEqual({
      check: false,
      channel: "develop",
    })
    expect(asked).not.toHaveBeenCalled()
  })

  it("asks what a new channel has at once while the check is on", async () => {
    const asked = vi.fn(async () => new Response("[]", { status: 200 }))
    setUpdateFetch(asked as unknown as typeof fetch)
    await saveUpdateConfig({ check: true, channel: "stable" })
    await connect()
    await propose({ update_channel: "develop" })
    expect(asked).not.toHaveBeenCalled()
    await decide((await newest()).row.id)
    expect(asked).toHaveBeenCalled()
  })
})

describe("repeated calls' time for one tool, proposed", () => {
  const change = (minutes: unknown, tool = "memory", server = "pcp") => ({
    repeated_calls_tools: [{ server, tool, minutes }],
  })
  const own = async () => (await readDuplicateCalls(ctx)).tools["pcp/memory"]

  it("sets minutes, never and back to the default, as the owner leaves it", async () => {
    await connect({ keepMemories: true })
    await propose(change(90))
    const { row, view } = await newest()
    expect(view.title).toBe("Change Repeated calls → Time for pcp/memory?")
    expect(view.lines[0]).toContain("the default time → 90 minutes")
    const [field] = view.settingsChange!.fields

    const bad = await decide(row.id, { settings: { [field!.key]: "soon" } })
    expect(JSON.stringify(bad)).toContain("whole number of minutes")
    expect(await own()).toBeUndefined()
    await decide(row.id, { settings: { [field!.key]: "45" } })
    expect(await own()).toBe(45)

    const read = await client.callTool(entryCall("get_settings", {}))
    expect(read.structuredContent).toMatchObject({
      repeated_calls_tools: [{ server: "pcp", tool: "memory", minutes: 45 }],
    })

    await propose(change("never"))
    const never = await newest()
    expect(never.view.warning).toContain("would run every time")
    await decide(never.row.id)
    expect(await own()).toBe("exempt")

    await propose(change(null))
    await decide((await newest()).row.id)
    expect(await own()).toBeUndefined()
  })

  it("writes nothing once that tool's time changed since", async () => {
    await connect({ keepMemories: true })
    await propose(change(90))
    await setDuplicateCallWindow(ctx, "pcp", "memory", 10)
    await decide((await newest()).row.id)
    expect(await own()).toBe(10)
  })

  it("names a server's tool by its short name, and neither names nor lists a blocked one", async () => {
    const { id } = await createServer(ctx, {
      name: "Postcards",
      url: "https://postcards.example.com/mcp",
      authType: "none",
    })

    for (const plainName of ["send_postcard", "burn_postcard"]) {
      await db().mcpTool.create({
        data: {
          id: randomUUID(),
          serverId: id,
          plainName,
          plainDescription: "Does one thing.",
          plainInputSchema: '{"type":"object"}',
        },
      })
      await setDuplicateCallWindow(ctx, id, plainName, 10)
    }

    const other = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
      serverIds: [],
    })
    await setToolAccess(ctx, other.id, id, "burn_postcard", "blocked")
    await setToolAccessShared(ctx, other.id, id, "burn_postcard", true)
    await connect()

    const read = textOf(await client.callTool(entryCall("get_settings", {})))
    expect(read).toContain("postcards/send_postcard 10 min")
    expect(read).not.toContain("burn_postcard")

    const blocked = await propose(change(5, "burn_postcard", "postcards"))
    const unknown = await propose(change(5, "none_such", "postcards"))
    expect(blocked.isError).toBe(true)
    expect(blocked.text.replaceAll("burn_postcard", "none_such")).toBe(
      unknown.text,
    )

    await propose(change("never", "send_postcard", "postcards"))
    await decide((await newest()).row.id)
    expect((await readDuplicateCalls(ctx)).tools).toEqual({
      [`${id}/send_postcard`]: "exempt",
      [`${id}/burn_postcard`]: 10,
    })
  })

  it("refuses a tool it does not reach, one that is not held back, and a time out of bounds", async () => {
    await connect({ keepMemories: true })

    for (const changes of [
      change(90, "send", "elsewhere"),
      change(90, "get_settings"),
      change(0),
      change(1441),
      change("exempt"),
    ]) {
      expect((await propose(changes)).isError, JSON.stringify(changes)).toBe(
        true,
      )
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("the assistant's own instructions, proposed", () => {
  it("shows both texts whole, writes the owner's version, and leaves other assistants' alone", async () => {
    const other = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
      serverIds: [],
    })
    const others = await getTokenInstructions(ctx, other.id)
    await connect()
    const { id } = await db().apiToken.findFirstOrThrow({
      where: { id: { not: other.id } },
    })
    await saveTokenInstructions(ctx, id, "Be brief.")

    const asked = await propose({
      own_instructions: "Be brief.\nAnswer in Dutch.",
    })
    expect(asked.isError, asked.text).toBe(false)
    const { row, view } = await newest()
    expect(view.full).toEqual([
      { label: "Instructions now", text: "Be brief." },
      {
        label: "Instructions as proposed",
        text: "Be brief.\nAnswer in Dutch.",
      },
    ])
    expect(view.warning).toContain("read it whole")

    await decide(row.id, {
      settings: {
        own_instructions: "Be brief.\nAnswer in English.",
      },
    })
    expect((await getTokenInstructions(ctx, id)).text).toBe(
      "Be brief.\nAnswer in English.",
    )
    expect(await getTokenInstructions(ctx, other.id)).toEqual(others)
  })

  it("refuses hidden characters and a text that is too long", async () => {
    await connect()

    for (const text of ["zero\u200bwidth", "a".repeat(4001)]) {
      expect((await propose({ own_instructions: text })).isError).toBe(true)
    }
    expect(await db().permissionRequest.count()).toBe(0)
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

describe("measuring voice calls", () => {
  it("is proposed, and on only once the owner says so", async () => {
    await connect()
    const asked = await propose({ voice_measure_calls: true })
    expect(asked.isError, asked.text).toBeFalsy()
    expect((await readTuning(ctx)).measure).toBe(false)
    await decidePermission(ctx, (await newest()).row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect((await readTuning(ctx)).measure).toBe(true)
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
    expect(value.settings.filter(({ key }) => /voice/.test(key))).toMatchObject(
      [{ key: "voice_call_skills" }, { key: "voice_measure_calls" }],
    )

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

describe("the skills of voice calls", () => {
  const skill = (name: string) =>
    createSkill(ctx, {
      name,
      description: `How to ${name}.`,
      body: "Step one.",
      tools: [],
    })
  const read = async () =>
    (await client.callTool(entryCall("get_settings", {})))
      .structuredContent as {
      settings: Array<{ key: string; value: unknown; proposable: boolean }>
    }
  const field = async () =>
    (await read()).settings.find(({ key }) => key === "voice_call_skills")

  it("are proposed by name and saved by the owner", async () => {
    await skill("voice-manners")
    const { id } = await skill("agenda")
    await connect()

    expect((await propose({ voice_call_skills: "no-such" })).text).toContain(
      "no shared skill called no-such",
    )
    expect((await propose({ voice_call_skills: "Not A Name" })).isError).toBe(
      true,
    )
    await propose({ voice_call_skills: " voice-manners,agenda, agenda" })
    expect(await readCallSkills(ctx)).toEqual([])
    await decidePermission(ctx, (await newest()).row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })

    expect((await readCallSkills(ctx)).map(({ name }) => name)).toEqual([
      "voice-manners",
      "agenda",
    ])
    expect(await field()).toMatchObject({ value: "voice-manners, agenda" })

    // A deleted skill is no longer among them.
    await deleteSkill(ctx, id)
    expect(await field()).toMatchObject({ value: "voice-manners" })
  })

  it("hide one the assistant does not see, and take no more than a few", async () => {
    const { id } = await skill("private-matters")
    await connect()
    const token = await db().apiToken.findFirstOrThrow()
    await setTokenSkills(ctx, token.id, { all: false, skillIds: [] })

    expect(
      (await propose({ voice_call_skills: "private-matters" })).text,
    ).toContain("no shared skill called private-matters")
    await writeCallSkills(ctx, [id])
    expect(await field()).toMatchObject({ value: null, proposable: false })
    expect(JSON.stringify(await read())).not.toContain("private-matters")
    expect((await propose({ voice_call_skills: null })).isError).toBe(true)

    const many = await Promise.all(
      ["a", "b", "c", "d", "e"].map((name) => skill(name)),
    )
    await expect(
      writeCallSkills(ctx, [id, ...many.map((one) => one.id)]),
    ).rejects.toThrow(/at most 5/)
    await expect(writeCallSkills(ctx, ["gone"])).rejects.toThrow(/any more/)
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
