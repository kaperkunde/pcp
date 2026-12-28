import {
  AGENT_PRESETS,
  readAgentConfig,
  writeAgentConfig,
  type AiAgentConfig,
} from "./agent/config"
import {
  AGENT_MAX_MODEL_CHARS,
  AGENT_MAX_STEPS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_MIN_STEPS,
  AGENT_MIN_TIMEOUT_MS,
} from "./agent/limits"
import {
  checkBrowserRegion,
  readBrowserRegion,
  type BrowserRegionSetting,
} from "./browser/region"
import { DUPLICATE_CALL_MS, DUPLICATE_WINDOW_MINUTES } from "./calls/limits"
import {
  readDuplicateCalls,
  setDuplicateCallDefault,
  type DuplicateCallsConfig,
} from "./calls/config"
import {
  checkVisionConnection,
  readVisionConfig,
  writeVisionConfig,
  type VisionConfig,
} from "./capabilities/vision"
import type { VaultContext } from "./context"
import { db } from "./db"
import {
  checkEmbeddingsConfig,
  readEmbeddingsConfig,
  writeEmbeddingsConfig,
  type EmbeddingsConfig,
} from "./embeddings/config"
import { EMBED_MAX_MODEL_CHARS } from "./embeddings/limits"
import { invalid, isPcpError, PcpError } from "./errors"
import { hiddenCharacter } from "./memories"
import { SECRET_META_SELECT, secretName } from "./secret-meta"
import { resolveSecretRef } from "./secret-refs"
import { SETTING_USES, type SettingWithSecret } from "./secret-uses"
import {
  checkWebSearchConfig,
  readWebSearchConfig,
  writeWebSearchConfig,
  type WebSearchConfig,
} from "./websearch/config"
import { PROVIDER_INFO, type WebSearchProvider } from "./websearch/providers"

/**
 * An assistant's proposal of the owner's settings (#264): a
 * `settings_change` request (propose_settings_change) that shows each
 * setting before and after, in plain words, with the assistant's note on
 * why, editable beside the approval, and writes only what the owner saved,
 * over the settings as they were when asked (`basis`). It always asks,
 * whatever the token's levels, and the AI agent never decides it: it is not
 * a tool call. get_settings reads the same fields.
 *
 * Only the fields below can be proposed. Everything else in Settings is the
 * owner's alone (OWNER_ONLY_SETTINGS says what and why): the password and
 * sign-ins, secrets' values, a server's credential and public-only rule, the
 * machine's own settings, export, restore and deleting the vault, the
 * browser's persistent profile, every level and what widens an assistant's
 * own reach, the AI agent's connection, tools and on switch, and the pace
 * an assistant's own pace never goes below. A provider's key is proposed
 * by the secret's name only, for a provider at the address PCP names
 * itself; an address someone types, a server or a service stays the
 * owner's.
 */

export const MAX_SETTINGS_NOTE = 300

/** A secret's name, as a proposal names it. */
const MAX_SECRET_NAME = 200

export const SETTINGS_CHANGE_KEYS = [
  "ai_agent_model",
  "ai_agent_review_steps",
  "ai_agent_review_seconds",
  "image_model_provider",
  "image_model",
  "image_model_key",
  "web_search_provider",
  "web_search_key",
  "embeddings_model",
  "embeddings_tools",
  "embeddings_skills",
  "embeddings_memories",
  "browser_time_zone",
  "browser_language",
  "repeated_calls_minutes",
] as const

export type SettingsKey = (typeof SETTINGS_CHANGE_KEYS)[number]

export type SettingValue = string | number | boolean | null

export function isSettingsKey(key: string): key is SettingsKey {
  return (SETTINGS_CHANGE_KEYS as readonly string[]).includes(key)
}

type AreaId =
  | "ai_agent"
  | "image_understanding"
  | "web_search"
  | "embeddings"
  | "browser"
  | "repeated_calls"

/** Where each group of settings lives on the owner's pages. */
export const SETTINGS_AREAS: Record<AreaId, { title: string; path: string }> = {
  ai_agent: { title: "AI agent", path: "/settings/agent" },
  image_understanding: {
    title: "Image understanding",
    path: "/plugins/describe_image",
  },
  web_search: { title: "Web search", path: "/settings#web-search" },
  embeddings: { title: "Search", path: "/settings#search" },
  browser: { title: "Browser", path: "/browser" },
  repeated_calls: {
    title: "Repeated calls",
    path: "/settings#repeated-calls",
  },
}

/** What PCP reads of the vault to show and check a proposal. */
type State = {
  agent: AiAgentConfig | null
  vision: VisionConfig | null
  webSearch: WebSearchConfig | null
  embeddings: EmbeddingsConfig | null
  region: BrowserRegionSetting
  duplicates: DuplicateCallsConfig
  /** The vault's text secrets: id to name. */
  secrets: Map<string, string>
}

type Choice = { value: string; label: string }

type FieldDef = {
  area: AreaId
  label: string
  /** What it changes, in a line the owner reads. */
  affects: string
  type: "text" | "integer" | "boolean" | "choice" | "secret"
  /** May be null: PCP's default, the machine's own, or no key. */
  nullable: boolean
  /** What null means, in words. */
  nullShown?: string
  unit?: string
  min?: number
  max?: number
  maxChars?: number
  choices?: readonly Choice[]
  /**
   * The value now; undefined where it cannot be proposed until the owner
   * sets the area up (`unavailable` says so).
   */
  read: (state: State) => SettingValue | undefined
  unavailable?: string
}

const PRESET_CHOICES: Choice[] = (
  Object.keys(AGENT_PRESETS) as Array<keyof typeof AGENT_PRESETS>
).map((value) => ({ value, label: AGENT_PRESETS[value].title }))

/** Web search providers at their own public address: never one the owner runs. */
const HOSTED_SEARCH: Choice[] = (
  Object.values(PROVIDER_INFO) as Array<
    (typeof PROVIDER_INFO)[WebSearchProvider]
  >
)
  .filter((info) => !info.ownAddress)
  .map((info) => ({ value: info.id, label: info.title }))

const NO_AGENT =
  "The AI agent is not set up. Only the owner sets it up, on Settings → AI agent."
const NO_EMBEDDINGS =
  "Search has no embeddings provider. Only the owner chooses one, on Settings → Search."

const secretOf = (state: State, id: string | null | undefined) =>
  id ? (state.secrets.get(id) ?? "(a secret that is gone)") : null

const FIELDS: Record<SettingsKey, FieldDef> = {
  ai_agent_model: {
    area: "ai_agent",
    label: "Model",
    affects:
      "The model that reviews every permission request, as the provider names it.",
    type: "text",
    nullable: false,
    maxChars: AGENT_MAX_MODEL_CHARS,
    read: (state) => state.agent?.model,
    unavailable: NO_AGENT,
  },
  ai_agent_review_steps: {
    area: "ai_agent",
    label: "Steps per review",
    affects:
      "How many turns the agent may take on one review, each with the tool calls it asks for.",
    type: "integer",
    nullable: false,
    unit: "steps",
    min: AGENT_MIN_STEPS,
    max: AGENT_MAX_STEPS,
    read: (state) => state.agent?.features.reviewRequests.maxSteps,
    unavailable: NO_AGENT,
  },
  ai_agent_review_seconds: {
    area: "ai_agent",
    label: "Time limit",
    affects:
      "The longest one review may take, all its turns together; past it the review stops and the request waits for you.",
    type: "integer",
    nullable: false,
    unit: "seconds",
    min: AGENT_MIN_TIMEOUT_MS / 1000,
    max: AGENT_MAX_TIMEOUT_MS / 1000,
    read: (state) =>
      state.agent
        ? Math.round(state.agent.features.reviewRequests.timeoutMs / 1000)
        : undefined,
    unavailable: NO_AGENT,
  },
  image_model_provider: {
    area: "image_understanding",
    label: "Provider",
    affects:
      "Who describe_image sends pictures to, at the provider's own address.",
    type: "choice",
    nullable: false,
    nullShown: "none",
    choices: PRESET_CHOICES,
    read: (state) => state.vision?.provider ?? null,
  },
  image_model: {
    area: "image_understanding",
    label: "Model",
    affects: "The model describe_image asks about a picture.",
    type: "text",
    nullable: false,
    nullShown: "none",
    maxChars: AGENT_MAX_MODEL_CHARS,
    read: (state) => state.vision?.model ?? null,
  },
  image_model_key: {
    area: "image_understanding",
    label: "API key",
    affects:
      "The secret PCP sends the image model's provider as its API key; its value never reaches an assistant.",
    type: "secret",
    nullable: true,
    nullShown: "no key",
    maxChars: MAX_SECRET_NAME,
    read: (state) =>
      state.vision ? secretOf(state, state.vision.secretId) : null,
  },
  web_search_provider: {
    area: "web_search",
    label: "Provider",
    affects: "Who answers web_search, at the provider's own address.",
    type: "choice",
    nullable: false,
    nullShown: "none",
    choices: HOSTED_SEARCH,
    read: (state) => state.webSearch?.provider ?? null,
  },
  web_search_key: {
    area: "web_search",
    label: "API key",
    affects:
      "The secret PCP sends the search provider as its API key; its value never reaches an assistant.",
    type: "secret",
    nullable: true,
    nullShown: "no key",
    maxChars: MAX_SECRET_NAME,
    read: (state) =>
      state.webSearch ? secretOf(state, state.webSearch.secretId) : null,
  },
  embeddings_model: {
    area: "embeddings",
    label: "Embeddings model",
    affects:
      "The model search's embeddings come from. Every cached vector is made again with it.",
    type: "text",
    nullable: true,
    nullShown: "the server's own",
    maxChars: EMBED_MAX_MODEL_CHARS,
    read: (state) =>
      state.embeddings ? state.embeddings.model || null : undefined,
    unavailable: NO_EMBEDDINGS,
  },
  embeddings_tools: {
    area: "embeddings",
    label: "Embed tools",
    affects:
      "Whether tools' names and descriptions are sent to the embeddings provider, to find them by meaning.",
    type: "boolean",
    nullable: false,
    read: (state) => state.embeddings?.embed.tools,
    unavailable: NO_EMBEDDINGS,
  },
  embeddings_skills: {
    area: "embeddings",
    label: "Embed skills",
    affects: "Whether your skills' text is sent to the embeddings provider.",
    type: "boolean",
    nullable: false,
    read: (state) => state.embeddings?.embed.skills,
    unavailable: NO_EMBEDDINGS,
  },
  embeddings_memories: {
    area: "embeddings",
    label: "Embed memories",
    affects: "Whether memories' text is sent to the embeddings provider.",
    type: "boolean",
    nullable: false,
    read: (state) => state.embeddings?.embed.memories,
    unavailable: NO_EMBEDDINGS,
  },
  browser_time_zone: {
    area: "browser",
    label: "Time zone",
    affects:
      "The time zone pages in PCP's browser see. Saving it closes the browser, with its sign-ins saved.",
    type: "text",
    nullable: true,
    nullShown: "the machine's own",
    maxChars: 64,
    read: (state) => state.region.timeZone,
  },
  browser_language: {
    area: "browser",
    label: "Language",
    affects:
      "The language and region pages in PCP's browser see, like nl-NL. Saving it closes the browser, with its sign-ins saved.",
    type: "text",
    nullable: true,
    nullShown: "the machine's own",
    maxChars: 35,
    read: (state) => state.region.locale,
  },
  repeated_calls_minutes: {
    area: "repeated_calls",
    label: "Default time",
    affects:
      "How long a Write or Destructive call is remembered, so the same call again is held back unless the assistant says why; tools with a time of their own keep it.",
    type: "integer",
    nullable: true,
    nullShown: `PCP's default, ${DUPLICATE_CALL_MS / 60_000} minutes`,
    unit: "minutes",
    min: DUPLICATE_WINDOW_MINUTES.min,
    max: DUPLICATE_WINDOW_MINUTES.max,
    read: (state) => state.duplicates.defaultMinutes ?? null,
  },
}

/** A field's definition: its words, type and bounds. */
export function settingsField(key: SettingsKey): Readonly<FieldDef> {
  return FIELDS[key]
}

/**
 * What only the owner changes, in the words get_settings and the tool's
 * description use (CLAUDE.md says why for each).
 */
export const OWNER_ONLY_SETTINGS: readonly string[] = [
  "the password, the recovery key, Touch ID, sessions and sign-ins",
  "secrets' values (a key is proposed by the secret's name only)",
  "a server's credential and its public-only rule (private addresses)",
  "the machine's settings: dynamic DNS (get_settings reads how it goes), HTTPS, pcp.gg, the public address, updates, the cleanup and resources",
  "export, restore and deleting the vault",
  "the browser's persistent profile and its sites, sign-in imports and installing Chromium",
  "tool, folder, group, site and exit levels and a token's own options (propose_tool_access and propose_tool_groups propose what they can)",
  "the AI agent's provider, address, key, tools, instructions and whether it reviews requests",
  "a provider at an address someone types, a server or a service (search's embeddings, a SearXNG search, a custom image model)",
  "pacing: the owner's pace is the floor an assistant's own pace never goes below",
  "repeated calls' times per tool",
  "PCP Voice's providers, their addresses and keys, and which phones get them (the model and voice of one are not proposed here: change_voice, a tool of the server PCP Voice that search finds, sets them)",
  "where reports about PCP go, and whether they go by themselves",
]

async function readState(ctx: VaultContext): Promise<State> {
  const [agent, vision, webSearch, embeddings, region, duplicates, rows] =
    await Promise.all([
      readAgentConfig(ctx),
      readVisionConfig(ctx),
      readWebSearchConfig(ctx),
      readEmbeddingsConfig(ctx),
      readBrowserRegion(ctx),
      readDuplicateCalls(ctx),
      db().secret.findMany({
        where: { vaultId: ctx.vaultId, kind: "text" },
        select: SECRET_META_SELECT,
      }),
    ])

  return {
    agent,
    vision,
    webSearch,
    embeddings,
    region,
    duplicates,
    secrets: new Map(rows.map((row) => [row.id, secretName(ctx, row)])),
  }
}

/** A value in the owner's words. */
export function shownSetting(key: SettingsKey, value: SettingValue): string {
  const def = FIELDS[key]

  if (value === null) {
    return def.nullShown ?? "none"
  }

  switch (def.type) {
    case "boolean":
      return value ? "on" : "off"
    case "integer":
      return def.unit
        ? `${value} ${value === 1 ? def.unit.replace(/s$/, "") : def.unit}`
        : String(value)
    case "choice":
      return (
        def.choices?.find((choice) => choice.value === value)?.label ??
        providerTitle(key, String(value))
      )
    case "secret":
      return `the secret "${String(value)}"`
    case "text":
      return `"${String(value)}"`
  }
}

/** A provider PCP shows but no proposal may choose: the owner's own. */
function providerTitle(key: SettingsKey, value: string): string {
  if (key === "image_model_provider" && value === "custom") {
    return "a model at your own address"
  }

  if (key === "web_search_provider" && value in PROVIDER_INFO) {
    return PROVIDER_INFO[value as WebSearchProvider].title
  }

  return value
}

/**
 * A value as an assistant or the owner gave it, checked against its field:
 * one line of text without hidden characters, a whole number in bounds, a
 * listed choice, a secret by name. Throws words for whoever gave it.
 */
export function checkSettingValue(
  key: SettingsKey,
  raw: unknown,
): SettingValue {
  const def = FIELDS[key]
  const name = `${SETTINGS_AREAS[def.area].title} → ${def.label}`

  if (raw === null || raw === undefined || raw === "") {
    if (def.nullable) {
      return null
    }

    throw invalid(`${name} cannot be left empty.`)
  }

  switch (def.type) {
    case "boolean":
      if (typeof raw !== "boolean") {
        throw invalid(`${name} is on (true) or off (false).`)
      }
      return raw
    case "integer": {
      const value = typeof raw === "string" ? Number(raw.trim()) : raw

      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < def.min! ||
        value > def.max!
      ) {
        throw invalid(
          `${name} is a whole number of ${def.unit} from ${def.min} to ${def.max}.`,
        )
      }
      return value
    }
    case "choice": {
      if (
        typeof raw !== "string" ||
        !def.choices?.some((choice) => choice.value === raw)
      ) {
        throw invalid(
          `${name} is one of ${def.choices?.map((choice) => choice.value).join(", ")}.`,
        )
      }
      return raw
    }
    case "text":
    case "secret": {
      if (typeof raw !== "string") {
        throw invalid(`${name} is text.`)
      }

      const value = raw.trim()

      if (!value) {
        if (def.nullable) return null
        throw invalid(`${name} cannot be left empty.`)
      }

      if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) {
        throw invalid(`Keep ${name} on one line.`)
      }

      const hidden = hiddenCharacter(value)

      if (hidden) {
        throw invalid(
          `${name} holds a character that does not show on screen (${hidden}). Take it out.`,
        )
      }

      if ([...value].length > def.maxChars!) {
        throw invalid(`Keep ${name} to ${def.maxChars} characters.`)
      }

      return value
    }
  }
}

/** The note on a proposal: why, on one line, short enough to read whole. */
export function checkSettingsNote(input: string): string {
  const note = input.trim()

  if (!note) {
    throw invalid("Say in note why, in a line the owner reads.")
  }

  if (/[\r\n\u2028\u2029]/u.test(note)) {
    throw invalid("Keep the note on one line.")
  }

  const hidden = hiddenCharacter(note)

  if (hidden) {
    throw invalid(
      `The note holds a character that does not show on screen (${hidden}). Take it out.`,
    )
  }

  if ([...note].length > MAX_SETTINGS_NOTE) {
    throw invalid(`Keep the note to ${MAX_SETTINGS_NOTE} characters.`)
  }

  return note
}

type Values = Partial<Record<SettingsKey, SettingValue>>

/**
 * How a key named in a proposal meets its secret's scope: an assistant's
 * proposal asks ("also allows" on the page), the owner's save is the grant.
 */
type KeyScope = { mode: "ask" | "granted"; alsoAllows: AlsoAllows[] }

/** A secret a proposal would let a setting send, outside its scope now. */
export type AlsoAllows = { secret: string; setting: string }

/**
 * One text secret by its name (resolveSecretRef, use "setting" with the
 * setting as its consumer), or words on why not.
 */
async function secretIdOf(
  ctx: VaultContext,
  name: string,
  setting: SettingWithSecret,
  scope: KeyScope,
): Promise<string> {
  const consumer = SETTING_USES[setting]
  const found = await resolveSecretRef(ctx, name, {
    kind: "setting",
    consumer: { id: consumer.id, name: consumer.name },
    scope: scope.mode,
  })

  if (!found) {
    throw invalid(
      `PCP holds no text secret called "${name}": name one list_secrets lists. A new secret is added by the owner under Secrets first.`,
    )
  }

  if (!found.inScope) {
    scope.alsoAllows.push({ secret: found.name, setting: consumer.name })
  }

  return found.id
}

const has = (values: Values, key: SettingsKey) => key in values

/**
 * The writes `values` make over `state`, checked as the owner's own save
 * of each area checks it: nothing is written here. Throws words for whoever
 * gave the values. Only the areas a value names are written.
 */
async function planWrites(
  ctx: VaultContext,
  state: State,
  values: Values,
  scope: KeyScope,
): Promise<Array<() => Promise<void>>> {
  const writes: Array<() => Promise<void>> = []
  const named = (prefix: string) =>
    Object.keys(values).some((key) => key.startsWith(prefix))

  if (named("ai_agent_")) {
    const agent = state.agent

    if (!agent) {
      throw invalid(NO_AGENT)
    }

    const feature = agent.features.reviewRequests
    const config: AiAgentConfig = {
      ...agent,
      model: has(values, "ai_agent_model")
        ? String(values.ai_agent_model)
        : agent.model,
      features: {
        reviewRequests: {
          ...feature,
          maxSteps: has(values, "ai_agent_review_steps")
            ? Number(values.ai_agent_review_steps)
            : feature.maxSteps,
          timeoutMs: has(values, "ai_agent_review_seconds")
            ? Number(values.ai_agent_review_seconds) * 1000
            : feature.timeoutMs,
        },
      },
    }

    writes.push(() => writeAgentConfig(ctx, config))
  }

  if (named("image_model")) {
    const base = state.vision
    const provider = has(values, "image_model_provider")
      ? (values.image_model_provider as VisionConfig["provider"])
      : base?.provider

    if (!provider) {
      throw invalid(
        "Image understanding has no model yet: pass image_model_provider, image_model and image_model_key together to set one up.",
      )
    }

    if (provider !== base?.provider && !has(values, "image_model_key")) {
      throw invalid(
        "A new image model provider takes its own key: pass image_model_key too, so no key goes to another provider.",
      )
    }

    const model = has(values, "image_model")
      ? String(values.image_model)
      : base?.model

    if (!model) {
      throw invalid("Pass image_model: the model the provider names.")
    }

    const secretId = has(values, "image_model_key")
      ? values.image_model_key === null
        ? null
        : await secretIdOf(
            ctx,
            String(values.image_model_key),
            "imageVision",
            scope,
          )
      : (base?.secretId ?? null)
    const config = await checkVisionConnection(ctx, {
      provider,
      ...(provider === "custom" && base?.url ? { url: base.url } : {}),
      model,
      secretId,
    })

    writes.push(() => writeVisionConfig(ctx, config))
  }

  if (named("web_search_")) {
    const base = state.webSearch
    const provider = has(values, "web_search_provider")
      ? (values.web_search_provider as WebSearchProvider)
      : base?.provider

    if (!provider) {
      throw invalid(
        "Web search has no provider yet: pass web_search_provider and web_search_key together to set one up.",
      )
    }

    if (provider !== base?.provider && !has(values, "web_search_key")) {
      throw invalid(
        "A new search provider takes its own key: pass web_search_key too, so no key goes to another provider.",
      )
    }

    const secretId = has(values, "web_search_key")
      ? values.web_search_key === null
        ? null
        : await secretIdOf(
            ctx,
            String(values.web_search_key),
            "webSearch",
            scope,
          )
      : (base?.secretId ?? null)
    // A search the owner runs keeps its address or service: only a key
    // may be proposed for it.
    const own =
      provider === base?.provider && PROVIDER_INFO[provider].ownAddress
        ? {
            ...(base.url ? { url: base.url } : {}),
            ...(base.service ? { service: base.service } : {}),
          }
        : {}
    const config = await checkWebSearchConfig(ctx, {
      provider,
      secretId,
      ...own,
    })

    writes.push(() => writeWebSearchConfig(ctx, config))
  }

  if (named("embeddings_")) {
    const base = state.embeddings

    if (!base) {
      throw invalid(NO_EMBEDDINGS)
    }

    const pick = (key: SettingsKey, now: boolean) =>
      has(values, key) ? Boolean(values[key]) : now
    const config = await checkEmbeddingsConfig(ctx, {
      ...base,
      model: has(values, "embeddings_model")
        ? String(values.embeddings_model ?? "")
        : base.model,
      embed: {
        tools: pick("embeddings_tools", base.embed.tools),
        skills: pick("embeddings_skills", base.embed.skills),
        memories: pick("embeddings_memories", base.embed.memories),
      },
    })

    writes.push(() => writeEmbeddingsConfig(ctx, config))
  }

  if (named("browser_")) {
    const input = {
      timeZone: has(values, "browser_time_zone")
        ? String(values.browser_time_zone ?? "")
        : (state.region.timeZone ?? ""),
      locale: has(values, "browser_language")
        ? String(values.browser_language ?? "")
        : (state.region.locale ?? ""),
    }

    checkBrowserRegion(input)
    writes.push(async () => {
      // Saving closes the browser with its sign-ins saved, as the owner's
      // own save on the Browser page does.
      const { saveRegion } = await import("./browser/owner")
      await saveRegion(ctx, input)
    })
  }

  if (has(values, "repeated_calls_minutes")) {
    const minutes = values.repeated_calls_minutes as number | null
    writes.push(() => setDuplicateCallDefault(ctx, minutes))
  }

  return writes
}

export type SettingsChange = {
  key: SettingsKey
  before: SettingValue
  after: SettingValue
}

export type SettingsChangeAsk = {
  changes: SettingsChange[]
  /** Why, in the assistant's words. */
  note: string
  /** The settings shown as they were: written only over these. */
  basis: string
  /**
   * The keys named that their secret's scope does not cover for the
   * setting now: the owner's yes allows them (the use is the grant).
   */
  alsoAllows?: AlsoAllows[]
}

function basisOf(changes: Array<{ key: SettingsKey; before: SettingValue }>) {
  return JSON.stringify(
    [...changes]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((change) => [change.key, change.before]),
  )
}

/**
 * A proposal read against the settings now, checked as the owner's save
 * would check it; null when it changes nothing. A key is named by the
 * secret's name, and only by a token that may list them (`secretNames`).
 */
export async function proposeSettingsChange(
  ctx: VaultContext,
  input: Record<string, unknown>,
  note: string,
  { secretNames }: { secretNames: boolean },
): Promise<SettingsChangeAsk | null> {
  const said = checkSettingsNote(note)
  const state = await readState(ctx)
  const changes: SettingsChange[] = []

  for (const [key, raw] of Object.entries(input)) {
    if (raw === undefined) continue

    if (!isSettingsKey(key)) {
      throw invalid(`${key} is not a setting an assistant can propose.`)
    }

    const def = FIELDS[key]
    const before = def.read(state)

    if (before === undefined) {
      throw invalid(def.unavailable ?? `${def.label} cannot be proposed now.`)
    }

    if (def.type === "secret" && !secretNames) {
      throw invalid(
        "Only a token that may manage API endpoints names the owner's secrets. Ask the owner to choose the key on their page instead.",
      )
    }

    const after = checkSettingValue(key, raw)

    if (after !== before) {
      changes.push({ key, before, after })
    }
  }

  if (changes.length === 0) {
    return null
  }

  const scope: KeyScope = { mode: "ask", alsoAllows: [] }

  await planWrites(ctx, state, valuesOf(changes), scope)

  return {
    ...(scope.alsoAllows.length > 0 ? { alsoAllows: scope.alsoAllows } : {}),
    changes: SETTINGS_CHANGE_KEYS.flatMap((key) =>
      changes.filter((change) => change.key === key),
    ),
    note: said,
    basis: basisOf(changes),
  }
}

function valuesOf(changes: Array<{ key: SettingsKey; after: SettingValue }>) {
  return Object.fromEntries(
    changes.map((change) => [change.key, change.after]),
  ) as Values
}

/** A change in a line: where it is, what it was and what it would be. */
export function settingsChangeLine(change: SettingsChange): string {
  const def = FIELDS[change.key]

  return `${SETTINGS_AREAS[def.area].title} → ${def.label}: ${shownSetting(change.key, change.before)} → ${shownSetting(change.key, change.after)}. ${def.affects}`
}

/** What the owner is shown of a proposal. */
export function describeSettingsAsk(ask: SettingsChangeAsk): {
  title: string
  lines: string[]
  warning: string | null
} {
  const one = ask.changes.length === 1 ? ask.changes[0]! : null
  const sent = ask.changes.flatMap((change) => {
    if (FIELDS[change.key].type !== "secret" || change.after === null) {
      return []
    }

    const provider = ask.changes.find(
      (other) =>
        other.key ===
        (change.key === "web_search_key"
          ? "web_search_provider"
          : "image_model_provider"),
    )?.after

    return [
      `Saving sends the secret "${String(change.after)}" to ${
        provider
          ? shownSetting(
              change.key === "web_search_key"
                ? "web_search_provider"
                : "image_model_provider",
              provider,
            )
          : `the ${SETTINGS_AREAS[FIELDS[change.key].area].title.toLowerCase()} provider`
      } with every request, as its API key.`,
    ]
  })

  return {
    title: one
      ? `Change ${SETTINGS_AREAS[FIELDS[one.key].area].title} → ${FIELDS[one.key].label}?`
      : `Change ${ask.changes.length} settings?`,
    lines: [
      ...ask.changes.map(settingsChangeLine),
      `Why, in the assistant's words: ${ask.note}`,
      "Only these change, and only if they are still as shown here. You can change the new values below before you save.",
    ],
    warning:
      sent.length > 0 || (ask.alsoAllows ?? []).length > 0
        ? [
            ...sent,
            ...(ask.alsoAllows ?? []).map(
              (also) =>
                `It also allows "${also.secret}" for ${also.setting}, which it is not allowed for now.`,
            ),
          ].join(" ")
        : null,
  }
}

/** One proposed setting as the page shows it, editable: no PCP code in the browser. */
export type SettingFieldShown = {
  key: SettingsKey
  area: string
  label: string
  type: FieldDef["type"]
  nullable: boolean
  nullShown: string | null
  unit: string | null
  min: number | null
  max: number | null
  choices: Choice[]
  /** What it is now, in words. */
  beforeShown: string
  /** The value filled in: the assistant's. */
  value: SettingValue
}

export type SettingsChangeShown = {
  fields: SettingFieldShown[]
  /** The vault's text secrets by name, where a key is among the fields. */
  secrets: string[]
}

/** A proposal's fields for the page, filled in with the assistant's values. */
export async function settingsChangeShown(
  ctx: VaultContext,
  ask: SettingsChangeAsk,
): Promise<SettingsChangeShown> {
  const keys = ask.changes.some(
    (change) => FIELDS[change.key].type === "secret",
  )
  const secrets = keys
    ? [...(await readState(ctx)).secrets.values()].sort()
    : []

  return {
    fields: ask.changes.map((change) => {
      const def = FIELDS[change.key]

      return {
        key: change.key,
        area: SETTINGS_AREAS[def.area].title,
        label: def.label,
        type: def.type,
        nullable: def.nullable,
        nullShown: def.nullShown ?? null,
        unit: def.unit ?? null,
        min: def.min ?? null,
        max: def.max ?? null,
        choices: [...(def.choices ?? [])],
        beforeShown: shownSetting(change.key, change.before),
        value: change.after,
      }
    }),
    secrets,
  }
}

/**
 * The values the owner left on the page: only the settings the request
 * shows, each checked as its field says. Left out, the assistant's.
 */
export function checkChosenSettings(
  ask: SettingsChangeAsk,
  chosen: unknown,
): Values {
  if (chosen === undefined || chosen === null) {
    return valuesOf(ask.changes)
  }

  if (typeof chosen !== "object" || Array.isArray(chosen)) {
    throw invalid("The settings did not arrive as the page sent them.")
  }

  const given = chosen as Record<string, unknown>

  for (const key of Object.keys(given)) {
    if (!ask.changes.some((change) => change.key === key)) {
      throw invalid(`${key} is not among the settings this request changes.`)
    }
  }

  return Object.fromEntries(
    ask.changes.map((change) => [
      change.key,
      change.key in given
        ? checkSettingValue(change.key, given[change.key])
        : change.after,
    ]),
  ) as Values
}

/**
 * The owner's yes: the values they left, written over the settings as they
 * were shown, or nothing. Words for the assistant, either way.
 */
export async function saveSettingsChange(
  ctx: VaultContext,
  ask: SettingsChangeAsk,
  chosen: Values | null,
): Promise<string> {
  const state = await readState(ctx)
  const now = ask.changes.map((change) => ({
    key: change.key,
    before: FIELDS[change.key].read(state) ?? null,
  }))

  if (basisOf(now) !== ask.basis) {
    throw new PcpError(
      "state",
      "These settings changed since this was asked, so nothing was saved. Read them again with get_settings and propose the change anew if it is still wanted.",
    )
  }

  const values = chosen ?? valuesOf(ask.changes)
  const changed: SettingsChange[] = ask.changes.flatMap((change) => {
    const after = values[change.key] ?? null
    return after === change.before ? [] : [{ ...change, after }]
  })

  if (changed.length === 0) {
    return "The owner kept these settings as they were."
  }

  let writes: Array<() => Promise<void>>

  try {
    // The owner's yes is the grant of a key they leave or choose.
    writes = await planWrites(ctx, state, valuesOf(changed), {
      mode: "granted",
      alsoAllows: [],
    })
  } catch (error) {
    if (isPcpError(error)) {
      throw new PcpError("state", `Nothing was saved: ${error.message}`)
    }

    throw error
  }

  for (const write of writes) {
    await write()
  }

  return `The owner saved: ${changed
    .map(
      (change) =>
        `${SETTINGS_AREAS[FIELDS[change.key].area].title} → ${FIELDS[change.key].label} ${shownSetting(change.key, change.after)} (was ${shownSetting(change.key, change.before)})`,
    )
    .join("; ")}.`
}

/** One setting as get_settings answers it. */
export type SettingRead = {
  key: SettingsKey
  area: string
  label: string
  type: FieldDef["type"]
  /** Null where it follows PCP's default or the machine's, or is not set. */
  value: SettingValue
  shown: string
  /** Whether it can be proposed now; `why_not` says what the owner does first. */
  proposable: boolean
  why_not?: string
  choices?: string[]
  min?: number
  max?: number
  unit?: string
}

/**
 * Every setting an assistant may propose, as it is now. A key is named
 * only for a token that may list the owner's secrets (`secretNames`);
 * others read whether one is set.
 */
export async function readSettingsForAssistant(
  ctx: VaultContext,
  { secretNames }: { secretNames: boolean },
): Promise<SettingRead[]> {
  const state = await readState(ctx)

  return SETTINGS_CHANGE_KEYS.map((key) => {
    const def = FIELDS[key]
    const read = def.read(state)
    const hidden = def.type === "secret" && !secretNames && read !== null
    const value = hidden ? "set" : (read ?? null)
    const whyNot =
      read === undefined
        ? def.unavailable
        : def.type === "secret" && !secretNames
          ? "Only a token that may manage API endpoints names the owner's secrets."
          : undefined

    return {
      key,
      area: SETTINGS_AREAS[def.area].title,
      label: def.label,
      type: def.type,
      value,
      shown: hidden
        ? "a secret"
        : read === undefined
          ? "not set up"
          : key === "web_search_provider" &&
              read !== null &&
              PROVIDER_INFO[read as WebSearchProvider]?.ownAddress
            ? `${PROVIDER_INFO[read as WebSearchProvider].title}, at the owner's own address`
            : shownSetting(key, read),
      proposable: whyNot === undefined,
      ...(whyNot ? { why_not: whyNot } : {}),
      ...(def.choices
        ? { choices: def.choices.map((choice) => choice.value) }
        : {}),
      ...(def.min !== undefined ? { min: def.min, max: def.max } : {}),
      ...(def.unit ? { unit: def.unit } : {}),
    }
  })
}
