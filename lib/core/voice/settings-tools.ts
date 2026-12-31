import { z } from "zod"

import {
  atLeastOne,
  defineInnerTool,
  type InnerTool,
  type ListedTool,
} from "../tools/family"
import { MAX_VOICE_ID_CHARS, MAX_VOICE_MODEL_CHARS } from "./limits"
import { VOICE_KINDS } from "./providers"

/**
 * The tools of PCP Voice's own server (settings-server.ts): what the app
 * speaks with, read, and the model and voice of a provider that is there,
 * changed. A provider, its address, its key and the phones that get it have
 * no argument here: they are the owner's alone.
 */

export const LIST_VOICES = "list_voices"
export const CHANGE_VOICE = "change_voice"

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
  ].map((tool) => [tool.name, tool as InnerTool]),
)

export function voiceSettingsTool(name: string): InnerTool | undefined {
  return TOOLS.get(name)
}

export function voiceSettingsTools(): ListedTool[] {
  return [...TOOLS.values()].map((tool) => tool.listed())
}
