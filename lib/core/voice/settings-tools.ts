import { z } from "zod"

import {
  atLeastOne,
  defineInnerTool,
  type InnerTool,
  type ListedTool,
} from "../tools/family"
import { CHAT_KINDS } from "./chat-kinds"
import {
  MAX_CHAT_MODEL_CHARS,
  MAX_VOICE_ID_CHARS,
  MAX_VOICE_MODEL_CHARS,
} from "./limits"
import { MAX_BAR, MIN_BAR } from "./line-bars"
import { VOICE_KINDS } from "./providers"
import { TUNING_UNITS } from "./tuning-values"

/**
 * The tools of PCP Voice's own server (settings-server.ts): what the app
 * speaks with, read, and the model and voice of a provider that is there,
 * changed; and the same of the gateways its plain chats go to. A provider, its address, its key and the phones that get it have
 * no argument here: they are the owner's alone.
 */

export const LIST_VOICES = "list_voices"
export const CHANGE_VOICE = "change_voice"
export const LIST_CHAT_MODELS = "list_chat_models"
export const CHANGE_CHAT_MODEL = "change_chat_model"
export const CHANGE_LINE_BARS = "change_line_bars"
export const LIST_VOICE_TUNING = "list_call_tuning"
export const CHANGE_VOICE_TUNING = "change_call_tuning"

const provider = z.string().trim().min(1).max(200)

const Named = z.object({ id: z.string(), name: z.string() })

/**
 * Null: not set. The model is then PCP's own choice, where it has one, and
 * the voice the app's, which PCP does not see.
 */
const Choice = z.object({
  model: z.string().nullable(),
  voice: z.string().nullable(),
})

const VoiceProviderRead = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(VOICE_KINDS),
  ready: z.boolean(),
  /** Why it cannot speak; null when it can. */
  problem: z.string().nullable(),
  in_use: Choice,
  set: Choice,
  kept_voices: z.array(Named),
})

const LISTED = z.object({
  providers: z.array(VoiceProviderRead),
  /** For the one provider asked about. */
  choices: z
    .object({
      models: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          maker: z.string().nullable(),
          price: z.string().nullable(),
          /** Orq only: whether the owner's workspace has it on. */
          turned_on: z.boolean().nullable(),
          acts_out_tone_tags: z.boolean(),
        }),
      ),
      /** Whether a model that is not listed can be set too. */
      other_models: z.boolean(),
      models_problem: z.string().nullable(),
      voices: z.array(
        Named.extend({
          description: z.string().nullable(),
          languages: z.array(z.string()),
        }),
      ),
      /** False: the provider may have voices that are not listed. */
      all_voices: z.boolean(),
      voices_problem: z.string().nullable(),
    })
    .optional(),
})

const CHANGED = z.object({
  provider: Named,
  before: Choice,
  after: Choice,
  in_use: Choice,
})

const CHATS_LISTED = z.object({
  gateways: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.enum(CHAT_KINDS),
      ready: z.boolean(),
      /** Why no chat can use it; null when one can. */
      problem: z.string().nullable(),
      /** What a chat starts with; null: the owner chooses one in the app. */
      default_model: z.string().nullable(),
    }),
  ),
  /** What decides about a line of a call when the owner says more first. */
  waiting_lines: z.object({
    /** Who is asked where the phone is not certain; null: nobody. */
    gateway: z.string().nullable(),
    model: z.string().nullable(),
    phone_bar: z.number(),
    model_bar: z.number(),
    /** How often each came, of the newest checks still in the request log. */
    outcomes: z.record(z.string(), z.number()),
  }),
  /** For the one gateway asked about. */
  models: z
    .array(Named.extend({ context_tokens: z.number().nullable() }))
    .optional(),
  models_problem: z.string().nullable().optional(),
})

const CHAT_CHANGED = z.object({
  gateway: Named,
  before: z.string().nullable(),
  after: z.string().nullable(),
})

const Bars = z.object({ phone_bar: z.number(), model_bar: z.number() })
const BARS_CHANGED = z.object({ before: Bars, after: Bars })
const bar = z.number().min(MIN_BAR).max(MAX_BAR).optional()

const Spread = z
  .object({ middle: z.number(), slow: z.number() })
  .nullable()
  .describe("The middle one, and the one a tenth is slower than.")
const Counts = z.object({
  turns: z.number(),
  wait_ms: Spread,
  answer_ms: Spread,
  sound_ms: Spread,
  first_sound_ms: Spread,
  cut_off: z.number().nullable(),
  ended_by: z.record(z.string(), z.number()),
  signals: z.record(z.string(), z.number()),
  lines: z.array(
    z.object({
      layer: z.enum(["phone", "model", "none"]),
      kept: z.number().optional(),
      dropped: z.number().optional(),
      passed_on: z.number().optional(),
      cut_off: z.number().optional(),
      certainty: Spread,
      ms: Spread,
    }),
  ),
})
const TUNING_LISTED = z.object({
  values: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      help: z.string(),
      unit: z.enum(TUNING_UNITS),
      /** Who goes by it. */
      of: z.enum(["pcp", "phone"]),
      value: z.number(),
      default: z.number(),
      min: z.number(),
      max: z.number(),
    }),
  ),
  /** The newest first; null is the default. */
  changes: z.array(
    z.object({
      name: z.string(),
      from: z.number().nullable(),
      to: z.number().nullable(),
      at: z.string(),
      by: z.enum(["owner", "assistant"]),
    }),
  ),
  measuring: z.boolean(),
  all: Counts,
  days: z.array(Counts.extend({ day: z.string() })),
})
const TUNING_CHANGED = z.object({
  name: z.string(),
  before: z.number(),
  after: z.number(),
  default: z.number(),
})

export type TuningListed = z.infer<typeof TUNING_LISTED>
export type TuningChanged = z.infer<typeof TUNING_CHANGED>
export type BarsChanged = z.infer<typeof BARS_CHANGED>
export type ChatsListed = z.infer<typeof CHATS_LISTED>
export type ChatChanged = z.infer<typeof CHAT_CHANGED>
export type VoicesListed = z.infer<typeof LISTED>
export type VoiceChanged = z.infer<typeof CHANGED>

const TOOLS: ReadonlyMap<string, InnerTool> = new Map(
  [
    defineInnerTool({
      name: LIST_VOICES,
      title: "List voices and speech models",
      description:
        "Lists the voices and speech models PCP Voice can speak with on the owner's phone: each voice provider set up in PCP, with the model and voice in use (a voice of null: the app chooses it, and PCP does not know which), whether it is ready, and the voices kept with it. Pass provider for the models and voices to choose from there, which PCP asks the provider for where it can. Read it before change_voice. Never a key.",
      input: z.object({
        provider: provider
          .optional()
          .describe(
            "A voice provider's id or name: answers that one, with the models and voices to choose from.",
          ),
      }),
      output: LISTED,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    }),
    defineInnerTool({
      name: CHANGE_VOICE,
      title: "Change the voice or speech model",
      description:
        "Changes the voice or speech model PCP Voice speaks with on the owner's phone: the model, the voice or both of a voice provider that is set up already (list_voices has their ids). What you leave out stays, except that a voice of one maker is not kept with another maker's model. Answers with the values before and after; pass the ones before to take it back. A phone in a call uses the change from the next thing said, unless the owner chose otherwise in the app itself. Adding or removing a provider, its address, its key and which phones get it are the owner's alone, on Settings → Voice.",
      input: z.object({
        provider: provider.describe(
          "The voice provider's name, which the owner reads when they are asked, or its id, from list_voices.",
        ),
        model: z
          .string()
          .min(1)
          .max(MAX_VOICE_MODEL_CHARS)
          .nullable()
          .optional()
          .describe(
            "The speech model's id. null for PCP's own choice, where it has one.",
          ),
        voice: z
          .string()
          .min(1)
          .max(MAX_VOICE_ID_CHARS)
          .nullable()
          .optional()
          .describe(
            "The voice's id at the provider, not its name where the two differ. null to let the app choose.",
          ),
      }),
      rules: [
        atLeastOne(
          ["model", "voice"],
          "Pass model, voice or both: what to change.",
        ),
      ],
      output: CHANGED,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
    defineInnerTool({
      name: LIST_CHAT_MODELS,
      title: "List chat gateways and models",
      description:
        "Lists the gateways the owner's plain voice chats in PCP Voice go to (a chat with a model alone, without any of PCP's tools), with the model each starts with and whether it is ready. Pass gateway for the models to choose from there, which PCP asks the gateway for. Also says what decides whether a waiting line of a call is still said when the owner says more first (waiting_lines), and how its checks came out. Read it before change_chat_model and change_line_bars. Never a key, and nothing of what was said in a chat.",
      input: z.object({
        gateway: provider
          .optional()
          .describe(
            "A chat gateway's id or name: answers that one, with the models to choose from.",
          ),
      }),
      output: CHATS_LISTED,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    }),
    defineInnerTool({
      name: CHANGE_CHAT_MODEL,
      title: "Change a chat gateway's model",
      description:
        "Changes the model a new plain voice chat in PCP Voice starts with at a gateway that is set up already (list_chat_models has their ids). Answers with the model before and after; pass the one before to take it back. A chat that was started keeps its model, and the owner can choose another in the app. Adding or removing a gateway, its name, address and key are the owner's alone, on Settings → Voice.",
      input: z.object({
        gateway: provider.describe(
          "The chat gateway's name, which the owner reads when they are asked, or its id, from list_chat_models.",
        ),
        model: z
          .string()
          .min(1)
          .max(MAX_CHAT_MODEL_CHARS)
          .nullable()
          .describe(
            "The model's id at the gateway. null for none: the owner then chooses one in the app.",
          ),
      }),
      output: CHAT_CHANGED,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
    defineInnerTool({
      name: CHANGE_LINE_BARS,
      title: "Change when a waiting line is still said",
      description:
        "Changes how certain something has to be before it decides, in a voice call, whether a line that waits is still said after the owner said more: the phone first (phone_bar), then the small model the owner chose for what the phone is not certain of (model_bar). Below both, the line goes back to the session. Higher: fewer wrong choices, more lines that go back. list_chat_models has the values now and how the checks came out. Answers with the values before and after; pass the ones before to take it back. Which model is asked is the owner's alone, on Settings → Voice.",
      input: z.object({
        phone_bar: bar.describe("The phone's bar. What you leave out stays."),
        model_bar: bar.describe("The model's bar."),
      }),
      rules: [
        atLeastOne(
          ["phone_bar", "model_bar"],
          "Pass phone_bar, model_bar or both: what to change.",
        ),
      ],
      output: BARS_CHANGED,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
    defineInnerTool({
      name: LIST_VOICE_TUNING,
      title: "List how calls are tuned",
      description:
        "Lists every value the calls of PCP Voice go by (how certain something has to be, how long PCP or the phone waits), each with its range, its default and what it was changed from, and how the turns of their calls went, together and by day: how long until a turn was sent (wait_ms, from their last word), until the answer was there and began (answer_ms and sound_ms, from then), which share was sent too early (cut_off), what the phone heard go wrong (signals), and what became of answers that waited while they said more, by what decided (lines). Only numbers, never what was said. measuring false: the owner does not let calls be measured; propose_settings_change has voice_measure_calls. A label of the phone's is its app's own words. Read it before change_call_tuning.",
      input: z.object({}),
      output: TUNING_LISTED,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
    defineInnerTool({
      name: CHANGE_VOICE_TUNING,
      title: "Tune a value calls go by",
      description:
        "Tunes one value the calls of PCP Voice go by, within its range (list_call_tuning has the names, ranges and how calls went). Take small steps, one value at a time, and look at the numbers of some days of calls before the next. Answers with the value before and after; pass the one before to take it back.",
      input: z.object({
        name: z.string().min(1).max(60).describe("The value's name."),
        value: z
          .number()
          .nullable()
          .describe("What it is to be. null for the default, also later ones."),
      }),
      output: TUNING_CHANGED,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
  ].map((tool) => [tool.name, tool as InnerTool]),
)

export function voiceSettingsTool(name: string): InnerTool | undefined {
  return TOOLS.get(name)
}

export function voiceSettingsTools(): ListedTool[] {
  return [...TOOLS.values()].map((tool) => tool.listed())
}
