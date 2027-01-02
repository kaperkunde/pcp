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
  duplicateCallsOverview,
  readDuplicateCalls,
  setDuplicateCallDefault,
  setDuplicateCallWindow,
  OWN_SERVER_ID,
  type DuplicateCallsConfig,
  type GuardOverride,
} from "./calls/config"
import {
  checkVisionConnection,
  readVisionConfig,
  writeVisionConfig,
  type VisionConfig,
} from "./capabilities/vision"
import {
  CLEANUP_SCHEDULES,
  MAX_CRON_CHARS,
  MIN_LOG_DAYS,
} from "./cleanup/limits"
import {
  checkCron,
  maxLogDays,
  getCleanupConfig,
  saveCleanupConfig,
  type CleanupConfig,
} from "./cleanup/state"
import { MAX_INSTRUCTIONS_CHARS, MAX_SKILL_NAME } from "./constants"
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
import {
  checkInstructions,
  getTokenInstructions,
  saveTokenInstructions,
} from "./instructions"
import { hiddenCharacter } from "./memories"
import type { ShownText } from "./permission-rules"
import { RESOURCE_BOUNDS } from "./resources/limits"
import {
  automaticResources,
  checkResourceConfig,
  getResourceConfig,
  readMachine,
  saveResourceConfig,
  type ResourceChoice,
  type ResourceConfig,
  type ResourceField,
} from "./resources/state"
import { SECRET_META_SELECT, secretName } from "./secret-meta"
import { resolveSecretRef } from "./secret-refs"
import { SETTING_USES, type SettingWithSecret } from "./secret-uses"
import { checkSkillName, skillsFor, tokenSkills } from "./skills"
import { accessKey } from "./tool-access"
import type { UpdateChannel } from "./updates/limits"
import {
  getUpdateConfig,
  saveUpdateConfig,
  type UpdateConfig,
} from "./updates/state"
import { readCallSkills, writeCallSkills } from "./voice/call-skills"
import { MAX_CALL_SKILLS } from "./voice/limits"
import { readTuning, setMeasuring } from "./voice/tuning"
import {
  checkWebSearchConfig,
  readWebSearchConfig,
  writeWebSearchConfig,
  type WebSearchConfig,
} from "./websearch/config"
import { PROVIDER_INFO, type WebSearchProvider } from "./websearch/providers"
import {
  featureOn,
  notInEditionMessage,
  requireFeature,
  type Feature,
} from "./edition"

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
 * sign-ins, secrets' values, a server's credential and public-only rule, how
 * the machine is reached, export, restore and deleting the vault, the
 * browser's persistent profile, every level and what widens an assistant's
 * own reach, the AI agent's connection, tools and on switch, and the pace
 * an assistant's own pace never goes below. A provider's key is proposed
 * by the secret's name only, for a provider at the address PCP names
 * itself; an address someone types, a server or a service stays the
 * owner's.
 *
 * The machine's upkeep (the cleanup, resources, the update check) is a host
 * setting: proposed here as the vault's are, and saved with the same
 * functions the Settings page uses. The instructions are the asking token's
 * own: another token's are never read or proposed, and text for every
 * assistant is a shared memory, proposed with the memory tool.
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
  "cleanup_schedule",
  "request_log_days",
  "resources_program_memory_mb",
  "resources_programs_at_once",
  "resources_largest_file_mb",
  "resources_kept_results_mb",
  "resources_browser_idle_minutes",
  "resources_own_store_mb",
  "resources_api_schema_mb",
  "update_check",
  "update_channel",
  "voice_call_skills",
  "voice_measure_calls",
  "own_instructions",
] as const

export type SettingsKey = (typeof SETTINGS_CHANGE_KEYS)[number]

/** Tools whose repeated-calls time one proposal may name. */
export const MAX_REPEATED_CALLS_TOOLS = 20

/**
 * One tool's own time against repeated calls: a setting per tool, so its key
 * holds the tool (accessKey) and the change its names.
 */
const TOOL_KEY = "repeated_calls_tool:"
type ToolSettingKey = `${typeof TOOL_KEY}${string}`

/** The tool such a key is about; `server` is its short name. */
export type SettingTool = { serverId: string; server: string; tool: string }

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
  | "cleanup"
  | "resources"
  | "updates"
  | "voice"
  | "instructions"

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
  cleanup: { title: "Cleanup", path: "/settings#cleanup" },
  resources: { title: "Resources", path: "/settings#resources" },
  updates: { title: "Updates", path: "/settings#updates" },
  voice: { title: "Voice", path: "/settings/voice" },
  instructions: { title: "This assistant", path: "/tokens" },
}

/** What PCP reads of the vault to show and check a proposal. */
type State = {
  agent: AiAgentConfig | null
  vision: VisionConfig | null
  webSearch: WebSearchConfig | null
  embeddings: EmbeddingsConfig | null
  region: BrowserRegionSetting
  duplicates: DuplicateCallsConfig
  cleanup: CleanupConfig
  resources: ResourceConfig
  /** What PCP picks for each resource the owner leaves to it. */
  picks: ResourceChoice
  updates: UpdateConfig
  /** The skills chosen for voice calls, by name. */
  callSkills: string[]
  /** Whether voice calls are measured (voice/measure.ts). */
  measureCalls: boolean
  /** The shared skills the asking token sees: the ones it may name. */
  seenSkills: Set<string>
  /** The asking token's own instructions; null for none. */
  instructions: string | null
  /** The vault's text secrets: id to name. */
  secrets: Map<string, string>
}

type Choice = { value: string; label: string }

type FieldDef = {
  /** The feature it is a setting of, when a PCP may not have it. */
  feature?: Feature
  area: AreaId
  label: string
  /** What it changes, in a line the owner reads. */
  affects: string
  type: "text" | "long_text" | "integer" | "boolean" | "choice" | "secret"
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
  /** What PCP uses while the value is null, where that depends on the machine. */
  pick?: (state: State) => number
  /** Its own check, after the type's; throws words for whoever gave it. */
  check?: (value: string) => SettingValue
  /** Its value in the owner's words, where the type does not say enough. */
  shown?: (value: string | number) => string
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

/** The resources by their key here (lib/core/resources/state.ts). */
const RESOURCE_KEYS = {
  resources_program_memory_mb: "programMemoryMb",
  resources_programs_at_once: "programsAtOnce",
  resources_largest_file_mb: "fileMb",
  resources_kept_results_mb: "keptMb",
  resources_browser_idle_minutes: "browserIdleMinutes",
  resources_own_store_mb: "storeMb",
  resources_api_schema_mb: "specMb",
} as const satisfies Partial<Record<SettingsKey, ResourceField>>

type ResourceKey = keyof typeof RESOURCE_KEYS

function resource(
  key: ResourceKey,
  label: string,
  unit: string,
  affects: string,
): FieldDef {
  const field = RESOURCE_KEYS[key]

  return {
    area: "resources",
    label,
    affects,
    type: "integer",
    nullable: true,
    nullShown: "PCP's pick for this machine",
    unit,
    ...RESOURCE_BOUNDS[field],
    read: (state) => state.resources[field],
    pick: (state) => state.picks[field],
  }
}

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
    feature: "browser",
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
    feature: "browser",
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
  cleanup_schedule: {
    area: "cleanup",
    label: "Schedule",
    affects:
      "When PCP removes what it no longer needs, as five cron fields in this machine's time zone; at least once a day.",
    type: "text",
    nullable: false,
    maxChars: MAX_CRON_CHARS,
    read: (state) => state.cleanup.cron,
    check: (value) => checkCron(value),
    shown: (value) => {
      const preset = CLEANUP_SCHEDULES.find((option) => option.cron === value)
      return preset ? `${preset.label} (${value})` : `"${value}"`
    },
  },
  request_log_days: {
    area: "cleanup",
    label: "Log kept",
    affects:
      "How many days of the log of assistants' calls are kept, today included; the cleanup deletes older ones.",
    type: "integer",
    nullable: false,
    unit: "days",
    min: MIN_LOG_DAYS,
    // A hosted PCP's operator may cap it.
    get max() {
      return maxLogDays()
    },
    read: (state) => state.cleanup.logDays,
  },
  resources_program_memory_mb: resource(
    "resources_program_memory_mb",
    "A program's memory",
    "MB",
    "What one program an assistant runs may hold.",
  ),
  resources_programs_at_once: resource(
    "resources_programs_at_once",
    "Programs at once",
    "programs",
    "How many programs run together, every token's; one more waits for its turn.",
  ),
  resources_largest_file_mb: resource(
    "resources_largest_file_mb",
    "Largest file",
    "MB",
    "The largest file PCP keeps for an assistant.",
  ),
  resources_kept_results_mb: resource(
    "resources_kept_results_mb",
    "Kept results per token",
    "MB",
    "What one token's kept results may hold together; past it, the oldest go first.",
  ),
  resources_browser_idle_minutes: resource(
    "resources_browser_idle_minutes",
    "Browser closes after",
    "minutes",
    "How long an unused browser stays open and holds memory.",
  ),
  resources_own_store_mb: resource(
    "resources_own_store_mb",
    "PCP's own store",
    "MB",
    "What assistants' files in PCP's own store may take of the disk.",
  ),
  resources_api_schema_mb: resource(
    "resources_api_schema_mb",
    "Largest API schema",
    "MB",
    "The largest OpenAPI document PCP reads for an API endpoint.",
  ),
  update_check: {
    area: "updates",
    feature: "updates",
    label: "Daily check",
    affects: "Whether PCP looks for a newer version by itself, once a day.",
    type: "boolean",
    nullable: false,
    read: (state) => state.updates.check,
  },
  update_channel: {
    area: "updates",
    feature: "updates",
    label: "Channel",
    affects:
      "Which versions PCP tells you of and installs when you say so. Where the daily check is on, saving another channel checks it at once.",
    type: "choice",
    nullable: false,
    choices: [
      { value: "stable", label: "stable (releases only)" },
      { value: "develop", label: "develop (every build, before its release)" },
    ],
    read: (state) => state.updates.channel,
  },
  voice_call_skills: {
    area: "voice",
    label: "Skills for voice calls",
    affects:
      "The skills a session is told to load as a voice call starts, and again after its context was compacted: their names, separated by commas.",
    type: "text",
    nullable: true,
    nullShown: "none",
    maxChars: MAX_CALL_SKILLS * (MAX_SKILL_NAME + 2),
    // A skill the token does not see is not named to it.
    read: ({ callSkills, seenSkills }) =>
      callSkills.every((name) => seenSkills.has(name))
        ? callSkills.join(", ") || null
        : undefined,
    unavailable:
      "The owner chose a skill for voice calls that this assistant does not see. Only the owner changes the choice, on Settings → Voice.",
    check: (value) => skillNames(value).join(", ") || null,
  },
  voice_measure_calls: {
    area: "voice",
    label: "Measure voice calls",
    affects:
      "Whether PCP and your phone note how each turn of your voice calls went, in numbers: how long everything took, what decided, and whether it went wrong. Never what was said. It stays in this PCP as long as your request log does.",
    type: "boolean",
    nullable: false,
    read: (state) => state.measureCalls,
  },
  own_instructions: {
    area: "instructions",
    label: "Instructions",
    affects:
      "What the assistant that asks is given as your instructions at the start of every conversation; no other assistant gets them.",
    type: "long_text",
    nullable: true,
    nullShown: "none",
    maxChars: MAX_INSTRUCTIONS_CHARS,
    read: (state) => state.instructions,
    check: (value) => checkInstructions(value) || null,
    shown: (value) =>
      `${String(value).length.toLocaleString("en")} characters of text`,
  },
}

/** Skills' names as a list separated by commas has them, each once. */
function skillNames(value: SettingValue): string[] {
  const names = String(value ?? "")
    .split(",")
    .filter((name) => name.trim() !== "")
    .map(checkSkillName)

  return [...new Set(names)]
}

/** A field's definition: its words, type and bounds. */
export function settingsField(key: SettingsKey): Readonly<FieldDef> {
  return FIELDS[key]
}

const toolKeyOf = (tool: SettingTool): ToolSettingKey =>
  `${TOOL_KEY}${accessKey(tool.serverId, tool.tool)}`

/** One tool's time against repeated calls, as a field. */
function toolField({ serverId, server, tool }: SettingTool): FieldDef {
  const { min, max } = DUPLICATE_WINDOW_MINUTES

  return {
    area: "repeated_calls",
    label: `Time for ${server}/${tool}`,
    affects: `How long the same call of this tool is remembered and held back: whole minutes from ${min} to ${max}, or never.`,
    type: "text",
    nullable: true,
    nullShown: "the default time",
    maxChars: 10,
    read: (state) => {
      const own = state.duplicates.tools[accessKey(serverId, tool)]
      return own === "exempt" ? "never" : (own ?? null)
    },
    check: (value) => {
      if (value.toLowerCase() === "never") {
        return "never"
      }

      const minutes = /^\d{1,5}$/.test(value) ? Number(value) : NaN

      if (!(minutes >= min && minutes <= max)) {
        throw invalid(
          `The time for ${server}/${tool} is a whole number of minutes from ${min} to ${max}, never, or empty for the default.`,
        )
      }

      return minutes
    },
    shown: (value) =>
      value === "never"
        ? "never held back"
        : `${value} ${value === 1 ? "minute" : "minutes"}`,
  }
}

/** The field a change is of: one of the list's, or one tool's. */
function fieldOf(change: Pick<SettingsChange, "key" | "tool">): FieldDef {
  if (change.tool) {
    return toolField(change.tool)
  }

  if (!isSettingsKey(change.key)) {
    throw invalid(`${change.key} is not a setting an assistant can propose.`)
  }

  return FIELDS[change.key]
}

/**
 * What only the owner changes, in the words get_settings and the tool's
 * description use (docs/rules/proposals.md says why for each).
 */
export const OWNER_ONLY_SETTINGS: readonly string[] = [
  "the password, the recovery key, Touch ID, sessions and sign-ins",
  "secrets' values (a key is proposed by the secret's name only)",
  "a server's credential and its public-only rule (private addresses)",
  "how the machine is reached: dynamic DNS (get_settings reads how it goes), HTTPS, pcp.gg and the public address",
  "export, restore and deleting the vault",
  "the browser's persistent profile and its sites, sign-in imports and installing Chromium",
  "tool, folder, group, site and exit levels and a token's own options (propose_tool_access and propose_tool_groups propose what they can; of a token's options only the asking token's own instructions are proposed here)",
  "another assistant's instructions (text for every assistant is a shared memory, proposed with the memory tool and `every`)",
  "the AI agent's provider, address, key, tools, instructions and whether it reviews requests",
  "a provider at an address someone types, a server or a service (search's embeddings, a SearXNG search, a custom image model)",
  "pacing: the owner's pace is the floor an assistant's own pace never goes below",
  "PCP Voice's providers and chat gateways, their addresses and keys, and which phones get a voice key (the model and voice of a provider and the model of a gateway are not proposed here: change_voice and change_chat_model, tools of the server PCP Voice that search finds, set them)",
  "where reports about PCP go, and whether they go by themselves",
]

async function readState(ctx: VaultContext, tokenId: string): Promise<State> {
  const [
    agent,
    vision,
    webSearch,
    embeddings,
    region,
    duplicates,
    cleanup,
    resources,
    updates,
    instructions,
    callSkills,
    tuning,
    seen,
    secrets,
  ] = await Promise.all([
    readAgentConfig(ctx),
    readVisionConfig(ctx),
    readWebSearchConfig(ctx),
    readEmbeddingsConfig(ctx),
    readBrowserRegion(ctx),
    readDuplicateCalls(ctx),
    getCleanupConfig(),
    getResourceConfig(),
    getUpdateConfig(),
    getTokenInstructions(ctx, tokenId),
    readCallSkills(ctx),
    readTuning(ctx),
    tokenSkills(ctx, tokenId).then(({ all, skillIds }) =>
      skillsFor(ctx, all ? null : skillIds, null),
    ),
    readSecretNames(ctx),
  ])

  return {
    agent,
    vision,
    webSearch,
    embeddings,
    region,
    duplicates,
    cleanup,
    resources,
    picks: automaticResources(resources, readMachine()),
    updates,
    callSkills: callSkills.map((skill) => skill.name),
    measureCalls: tuning.measure,
    seenSkills: new Set(seen.map((skill) => skill.name)),
    // PCP's suggestion, shown on the token's page until the owner saves
    // one, is not given to the assistant: it has none.
    instructions: instructions.saved ? instructions.text || null : null,
    secrets,
  }
}

/** The vault's text secrets: id to name. */
async function readSecretNames(
  ctx: VaultContext,
): Promise<Map<string, string>> {
  const rows = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, kind: "text" },
    select: SECRET_META_SELECT,
  })

  return new Map(rows.map((row) => [row.id, secretName(ctx, row)]))
}

/** A value in the owner's words; `pick` is what PCP uses for null. */
function shownValue(
  key: string,
  def: FieldDef,
  value: SettingValue,
  pick?: number,
): string {
  if (value === null) {
    const none = def.nullShown ?? "none"
    return pick === undefined ? none : `${none}, ${pick} ${def.unit}`
  }

  if (def.shown && typeof value !== "boolean") {
    return def.shown(value)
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
    case "long_text":
      return `"${String(value)}"`
  }
}

/** A change's value before or after, in the owner's words. */
function shownOf(change: SettingsChange, value: SettingValue): string {
  return shownValue(change.key, fieldOf(change), value, change.pick)
}

/** A provider PCP shows but no proposal may choose: the owner's own. */
function providerTitle(key: string, value: string): string {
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
  return checkValue(FIELDS[key], raw)
}

function checkValue(def: FieldDef, raw: unknown): SettingValue {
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
    case "long_text":
      if (typeof raw !== "string") {
        throw invalid(`${name} is text.`)
      }
      return def.check!(raw)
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

      return def.check ? def.check(value) : value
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

type Values = Partial<Record<SettingsKey | ToolSettingKey, SettingValue>>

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
  changes: SettingsChange[],
  scope: KeyScope,
  tokenId: string,
): Promise<Array<() => Promise<void>>> {
  const values = valuesOf(changes)
  const writes: Array<() => Promise<void>> = []

  // First: the one kind that can still be refused as it is written (a
  // server removed since).
  for (const { tool, after } of changes) {
    if (tool) {
      writes.push(() =>
        setDuplicateCallWindow(
          ctx,
          tool.serverId,
          tool.tool,
          after === "never" ? "exempt" : (after as GuardOverride | null),
        ),
      )
    }
  }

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

  if (has(values, "cleanup_schedule") || has(values, "request_log_days")) {
    const config: CleanupConfig = {
      cron: has(values, "cleanup_schedule")
        ? String(values.cleanup_schedule)
        : state.cleanup.cron,
      logDays: has(values, "request_log_days")
        ? Number(values.request_log_days)
        : state.cleanup.logDays,
    }

    writes.push(async () => {
      await saveCleanupConfig(config)
      const { reconcileCleanup } = await import("./cleanup/runtime")
      await reconcileCleanup()
    })
  }

  if (named("resources_")) {
    const config = { ...state.resources }

    for (const key of Object.keys(RESOURCE_KEYS) as ResourceKey[]) {
      if (has(values, key)) {
        config[RESOURCE_KEYS[key]] = values[key] as number | null
      }
    }

    checkResourceConfig(config, readMachine())
    writes.push(() => saveResourceConfig(config))
  }

  if (has(values, "voice_call_skills")) {
    const names = skillNames(values.voice_call_skills ?? null)
    const shared = await skillsFor(ctx, null, null)
    // The owner may choose any on the page, an assistant only what it sees.
    const ids = names.map((name) => {
      const found = shared.find((skill) => skill.name === name)

      if (!found || (scope.mode === "ask" && !state.seenSkills.has(name))) {
        throw invalid(
          `There is no shared skill called ${name}: name one search lists.`,
        )
      }

      return found.id
    })

    if (ids.length > MAX_CALL_SKILLS) {
      throw invalid(`Name at most ${MAX_CALL_SKILLS} skills for voice calls.`)
    }

    writes.push(() => writeCallSkills(ctx, ids))
  }

  if (has(values, "voice_measure_calls")) {
    const on = values.voice_measure_calls === true
    writes.push(() => setMeasuring(ctx, on))
  }

  if (has(values, "own_instructions")) {
    const text = String(values.own_instructions ?? "")
    writes.push(() => saveTokenInstructions(ctx, tokenId, text))
  }

  if (has(values, "update_check")) {
    const check = values.update_check === true
    writes.push(async () => {
      await saveUpdateConfig({ check })
      const { reconcileUpdates } = await import("./updates/runtime")
      await reconcileUpdates()
    })
  }

  // Last, and after update_check: it may ask GitHub what the channel has.
  if (has(values, "update_channel")) {
    const channel = values.update_channel as UpdateChannel
    writes.push(async () => {
      const { followChannel } = await import("./updates/runtime")
      await followChannel(channel)
    })
  }

  return writes
}

export type SettingsChange = {
  key: SettingsKey | ToolSettingKey
  before: SettingValue
  after: SettingValue
  /** The tool a repeated-calls time is for. */
  tool?: SettingTool
  /** What PCP used for null when it was asked (a resource it picks). */
  pick?: number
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

function basisOf(changes: Array<Pick<SettingsChange, "key" | "before">>) {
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
  asker: SettingsAsker,
): Promise<SettingsChangeAsk | null> {
  const { secretNames, tokenId } = asker
  const said = checkSettingsNote(note)
  const state = await readState(ctx, tokenId)
  const changes: SettingsChange[] = []
  const { repeated_calls_tools: tools, ...rest } = input

  for (const [key, raw] of Object.entries(rest)) {
    if (raw === undefined) continue

    if (!isSettingsKey(key)) {
      throw invalid(`${key} is not a setting an assistant can propose.`)
    }

    const def = FIELDS[key]
    // A setting of something this PCP does not have (lib/core/edition.ts).
    if (def.feature) {
      requireFeature(def.feature)
    }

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
      changes.push({
        key,
        before,
        after,
        ...(def.pick ? { pick: def.pick(state) } : {}),
      })
    }
  }

  const toolChanges = Array.isArray(tools)
    ? await repeatedCallsChanges(
        ctx,
        state,
        tools as RepeatedCallsTool[],
        asker.tools,
      )
    : []

  if (changes.length + toolChanges.length === 0) {
    return null
  }

  const scope: KeyScope = { mode: "ask", alsoAllows: [] }

  const all = [
    ...SETTINGS_CHANGE_KEYS.flatMap((key) =>
      changes.filter((change) => change.key === key),
    ),
    ...toolChanges,
  ]

  await planWrites(ctx, state, all, scope, tokenId)

  return {
    ...(scope.alsoAllows.length > 0 ? { alsoAllows: scope.alsoAllows } : {}),
    changes: all,
    note: said,
    basis: basisOf(all),
  }
}

/** Who reads or proposes: its token, and what that token may see. */
export type SettingsAsker = {
  tokenId: string
  /** It may name the owner's secrets. */
  secretNames: boolean
  /** The tools it reaches, none blocked; PCP's own on the server "pcp". */
  tools: SettingTool[]
}

/** One tool's time as an assistant names it. */
export type RepeatedCallsTool = {
  server: string
  tool: string
  minutes: number | "never" | null
}

/**
 * The times named per tool, against the tools the token reaches that the
 * guard watches. One it cannot see (or that is blocked) and one the guard
 * leaves alone are refused in the same words.
 */
async function repeatedCallsChanges(
  ctx: VaultContext,
  state: State,
  named: RepeatedCallsTool[],
  reach: SettingTool[],
): Promise<SettingsChange[]> {
  if (named.length === 0) {
    return []
  }

  const watched = new Set(
    (await duplicateCallsOverview(ctx)).choices.map((choice) => choice.key),
  )
  const changes = new Map<string, SettingsChange>()

  for (const entry of named) {
    const tool = reach.find(
      (known) => known.server === entry.server && known.tool === entry.tool,
    )
    const key = tool ? accessKey(tool.serverId, tool.tool) : ""

    // One that is no longer watched may still have its time taken back.
    if (!tool || (!watched.has(key) && !(key in state.duplicates.tools))) {
      throw invalid(
        `There is no tool ${entry.server}/${entry.tool} whose repeated calls PCP holds back. Only Write and Destructive tools are, by the server's short name (${OWN_SERVER_ID} for PCP's own) and the tool's exact name; search finds them.`,
      )
    }

    const def = toolField(tool)
    const before = def.read(state) ?? null
    const after = checkValue(
      def,
      entry.minutes === null ? null : String(entry.minutes),
    )

    changes.set(key, { key: toolKeyOf(tool), before, after, tool })
  }

  return [...changes.values()].filter(
    (change) => change.after !== change.before,
  )
}

function valuesOf(changes: Array<Pick<SettingsChange, "key" | "after">>) {
  return Object.fromEntries(
    changes.map((change) => [change.key, change.after]),
  ) as Values
}

/** A change in a line: where it is, what it was and what it would be. */
export function settingsChangeLine(change: SettingsChange): string {
  const def = fieldOf(change)

  return `${SETTINGS_AREAS[def.area].title} → ${def.label}: ${shownOf(change, change.before)} → ${shownOf(change, change.after)}. ${def.affects}`
}

/** What the owner should know before saving a change, beyond its line. */
function cautionOf({ key, before, after, tool }: SettingsChange): string[] {
  if (tool) {
    return after === "never"
      ? [
          `${tool.server}/${tool.tool} would run every time it is called, also when an assistant repeats a call by mistake.`,
        ]
      : []
  }

  switch (key) {
    case "request_log_days":
      return Number(after) < Number(before)
        ? [
            `The next cleanup deletes the log of assistants' calls older than ${after} ${after === 1 ? "day" : "days"}, for good.`,
          ]
        : []
    case "update_check":
      return after === false
        ? [
            "PCP would no longer tell you of new versions, security fixes included.",
          ]
        : []
    case "update_channel":
      return after === "develop"
        ? [
            "Builds of develop come before they are released and may have faults.",
          ]
        : []
    case "own_instructions":
      return after === null
        ? []
        : [
            "The assistant follows this text as your own words in every conversation: read it whole.",
          ]
    default:
      return []
  }
}

/** What the owner is shown of a proposal. */
export function describeSettingsAsk(ask: SettingsChangeAsk): {
  title: string
  lines: string[]
  warning: string | null
  /** A long text now and as proposed, whole. */
  full: ShownText[] | null
} {
  const cautions = ask.changes.flatMap(cautionOf)
  const full = ask.changes.flatMap((change): ShownText[] => {
    const def = fieldOf(change)

    return def.type === "long_text"
      ? [
          {
            label: `${def.label} now`,
            text: String(change.before ?? def.nullShown),
          },
          {
            label: `${def.label} as proposed`,
            text: String(change.after ?? def.nullShown),
          },
        ]
      : []
  })
  const one = ask.changes.length === 1 ? ask.changes[0]! : null
  const sent = ask.changes.flatMap((change) => {
    if (fieldOf(change).type !== "secret" || change.after === null) {
      return []
    }

    const provider = ask.changes.find(
      (other) =>
        other.key ===
        (change.key === "web_search_key"
          ? "web_search_provider"
          : "image_model_provider"),
    )

    return [
      `Saving sends the secret "${String(change.after)}" to ${
        provider
          ? shownOf(provider, provider.after)
          : `the ${SETTINGS_AREAS[fieldOf(change).area].title.toLowerCase()} provider`
      } with every request, as its API key.`,
    ]
  })

  return {
    title: one
      ? `Change ${SETTINGS_AREAS[fieldOf(one).area].title} → ${fieldOf(one).label}?`
      : `Change ${ask.changes.length} settings?`,
    lines: [
      ...ask.changes.map(settingsChangeLine),
      `Why, in the assistant's words: ${ask.note}`,
      "Only these change, and only if they are still as shown here. You can change the new values below before you save.",
    ],
    warning:
      sent.length + cautions.length + (ask.alsoAllows ?? []).length > 0
        ? [
            ...sent,
            ...cautions,
            ...(ask.alsoAllows ?? []).map(
              (also) =>
                `It also allows "${also.secret}" for ${also.setting}, which it is not allowed for now.`,
            ),
          ].join(" ")
        : null,
    full: full.length > 0 ? full : null,
  }
}

/** One proposed setting as the page shows it, editable: no PCP code in the browser. */
export type SettingFieldShown = {
  key: SettingsChange["key"]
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
  const keys = ask.changes.some((change) => fieldOf(change).type === "secret")
  const secrets = keys ? [...(await readSecretNames(ctx)).values()].sort() : []

  return {
    fields: ask.changes.map((change) => {
      const def = fieldOf(change)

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
        beforeShown: shownOf(change, change.before),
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
        ? checkValue(fieldOf(change), given[change.key])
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
  /** The token that asked: whose own instructions are meant. */
  tokenId: string,
): Promise<string> {
  const state = await readState(ctx, tokenId)
  const now = ask.changes.map((change) => ({
    key: change.key,
    before: fieldOf(change).read(state) ?? null,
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
    writes = await planWrites(
      ctx,
      state,
      changed,
      { mode: "granted", alsoAllows: [] },
      tokenId,
    )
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
        `${SETTINGS_AREAS[fieldOf(change).area].title} → ${fieldOf(change).label} ${shownOf(change, change.after)} (was ${shownOf(change, change.before)})`,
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
  { secretNames, tokenId }: SettingsAsker,
): Promise<SettingRead[]> {
  const state = await readState(ctx, tokenId)

  return SETTINGS_CHANGE_KEYS.map((key) => {
    const def = FIELDS[key]
    const off = def.feature && !featureOn(def.feature)
    const read = off ? undefined : def.read(state)
    const hidden = def.type === "secret" && !secretNames && read !== null
    const value = hidden ? "set" : (read ?? null)
    const whyNot =
      read === undefined
        ? off
          ? notInEditionMessage(def.feature!)
          : def.unavailable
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
            : shownValue(key, def, read, def.pick?.(state)),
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

/**
 * The tools with a repeated-calls time of their own, of those the token
 * reaches: what the owner set for others is not told.
 */
export async function readRepeatedCallsTools(
  ctx: VaultContext,
  { tools }: SettingsAsker,
): Promise<RepeatedCallsTool[]> {
  const own = (await readDuplicateCalls(ctx)).tools

  return tools.flatMap(({ serverId, server, tool }) => {
    const value = own[accessKey(serverId, tool)]

    return value === undefined
      ? []
      : [{ server, tool, minutes: value === "exempt" ? "never" : value }]
  })
}
