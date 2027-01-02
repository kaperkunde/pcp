import { checkRateLimit } from "@kaperkunde/security"
import type { CallToolResult } from "@modelcontextprotocol/server"

import { storeTools, type SyncResult } from "../catalogue"
import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, PcpError } from "../errors"
import { newId } from "../ids"
import type { OpenServer } from "../server-meta"
import { serverCreateData } from "../server-meta"
import { setServerStatus, slugify, uniqueSlug, VOICE_URL } from "../servers"
import { argumentsResult, familyError, refusalOf } from "../tools/family"
import { readChatGateways } from "./chat-config"
import { changeBars, changeChatModel, listChatModels } from "./chat-settings"
import {
  chooseVoice,
  readVoiceProviders,
  type VoiceChoice,
  type VoiceProvider,
} from "./config"
import { asVoiceError } from "./errors"
import { MAX_VOICE_ID_CHARS, VOICE_LIST_RATE } from "./limits"
import { orqModels } from "./orq-models"
import { cleanLine, VOICE_KIND_INFO } from "./providers"
import {
  CHANGE_CHAT_MODEL,
  CHANGE_LINE_BARS,
  CHANGE_VOICE_TUNING,
  LIST_CHAT_MODELS,
  LIST_VOICE_TUNING,
  LIST_VOICES,
  type VoiceChanged,
  type VoicesListed,
  voiceSettingsTool,
  voiceSettingsTools,
} from "./settings-tools"
import { voiceTarget, type VoiceTarget } from "./target"
import { changeVoiceTuning, listVoiceTuning } from "./tuning-tools"
import { listVoices } from "./voices"

/**
 * What PCP Voice speaks with as a server of PCP's own (kind "voice"), one
 * per vault, there once the owner has a voice provider or a chat gateway: so
 * its tools have levels like any tool's, ask to start with. They read the providers
 * and change the model and voice of one, by the checks of Settings → Voice;
 * no key is read here, and none is in an answer.
 */

const NAME = "PCP Voice"
const DESCRIPTION =
  "What the PCP Voice app on the owner's phone speaks with: the voice and speech model of each voice provider set up in PCP, the model its plain chats start with, when a waiting line of a call is still said, and the other values a call goes by."

async function findVoiceServer(ctx: VaultContext): Promise<string | null> {
  const row = await db().mcpServer.findFirst({
    where: { vaultId: ctx.vaultId, kind: "voice" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  })
  return row?.id ?? null
}

const making = new Map<string, Promise<string | null>>()

/** The servers this process wrote the tools of: an older PCP had others. */
const caughtUp = new Set<string>()

async function catchUp(ctx: VaultContext, id: string): Promise<void> {
  if (caughtUp.has(id)) return
  caughtUp.add(id)
  try {
    await syncVoiceSettingsTools(ctx, { id })
  } catch (error) {
    caughtUp.delete(id)
    console.error("[voice] could not update PCP Voice's tools", error)
  }
}

/**
 * The vault's server for PCP Voice, made with the first of either: on
 * the vault's next request, as its own store is. Null while there is none.
 */
export async function ensureVoiceServer(
  ctx: VaultContext,
): Promise<string | null> {
  const found = await findVoiceServer(ctx)
  if (found) {
    await catchUp(ctx, found)
    return found
  }
  if (
    (await readVoiceProviders(ctx)).length === 0 &&
    (await readChatGateways(ctx)).length === 0
  ) {
    return null
  }

  const pending = making.get(ctx.vaultId)
  if (pending) return pending

  const made = (async () => {
    const again = await findVoiceServer(ctx)
    if (again) return again
    const id = newId()

    await db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "voice",
        name: NAME,
        slug: await uniqueSlug(ctx, slugify(NAME)),
        description: DESCRIPTION,
        url: VOICE_URL,
        authType: "none",
      }),
    })
    await syncVoiceSettingsTools(ctx, { id })
    return id
  })()
  making.set(ctx.vaultId, made)

  try {
    return await made
  } finally {
    making.delete(ctx.vaultId)
  }
}

export async function syncVoiceSettingsTools(
  ctx: VaultContext,
  server: Pick<OpenServer, "id">,
): Promise<SyncResult> {
  const toolCount = await storeTools(ctx, server.id, voiceSettingsTools())
  await setServerStatus(ctx, server.id, "ok", "", { lastSyncedAt: new Date() })
  return { status: "ok", message: "", toolCount }
}

export async function callVoiceSettingsTool(
  ctx: VaultContext,
  server: Pick<OpenServer, "slug">,
  toolName: string,
  args: Record<string, unknown>,
  { publicUrl }: { publicUrl: string },
): Promise<CallToolResult> {
  const label = `${server.slug}/${toolName}`
  const tool = voiceSettingsTool(toolName)

  if (!tool) {
    return familyError(`There is no tool called ${toolName}.`, "not_found")
  }

  const checked = tool.check(args, { handles: false })
  if (!checked.fits) return argumentsResult(label, checked.problems)

  try {
    if (toolName === LIST_CHAT_MODELS) {
      return await listChatModels(ctx, checked.args as { gateway?: string })
    }
    if (toolName === CHANGE_CHAT_MODEL) {
      return await changeChatModel(
        ctx,
        checked.args as { gateway: string; model: string | null },
      )
    }
    if (toolName === CHANGE_LINE_BARS) {
      return await changeBars(
        ctx,
        checked.args as { phone_bar?: number; model_bar?: number },
      )
    }
    if (toolName === LIST_VOICE_TUNING) return await listVoiceTuning(ctx)
    if (toolName === CHANGE_VOICE_TUNING) {
      return await changeVoiceTuning(
        ctx,
        checked.args as { name: string; value: number | null },
      )
    }

    return toolName === LIST_VOICES
      ? await list(ctx, checked.args as { provider?: string }, publicUrl)
      : await change(ctx, checked.args as VoiceChoice & { provider: string })
  } catch (error) {
    const refusal = refusalOf(error, label)
    if (refusal) return refusal
    throw error
  }
}

function answer(value: object, text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: value as Record<string, unknown>,
  }
}

/** A provider by its id, or by its name where only one has it. */
async function named(ctx: VaultContext, given: string): Promise<VoiceProvider> {
  const providers = await readVoiceProviders(ctx)
  const byId = providers.find((one) => one.id === given)
  if (byId) return byId
  const wanted = given.toLowerCase()
  const byName = providers.filter((one) => one.name.toLowerCase() === wanted)
  if (byName.length === 1) return byName[0]!

  const known = providers.map((one) => `${one.id} (${one.name})`).join(", ")
  throw byName.length > 1
    ? invalid(
        `More than one voice provider is called that: use its id: ${known}.`,
      )
    : new PcpError(
        "not_found",
        `There is no such voice provider. Set up: ${known || "none"}. Only the owner adds one, on Settings → Voice.`,
      )
}

const inUse = (target: VoiceTarget) => ({
  model: target.defaultModel,
  voice: target.defaultVoice,
})
const chosen = (provider: VoiceProvider) => ({
  model: provider.defaultModel ?? null,
  voice: provider.defaultVoice ?? null,
})
const said = ({ model, voice }: ReturnType<typeof inUse>) =>
  `model ${model ?? "none"}, voice ${voice ?? "the app's choice"}`

// ---- Reading ------------------------------------------------------------------

async function list(
  ctx: VaultContext,
  { provider: asked }: { provider?: string },
  publicUrl: string,
): Promise<CallToolResult> {
  const providers = asked
    ? [await named(ctx, asked)]
    : await readVoiceProviders(ctx)
  const known = await Promise.all(
    providers.map(async (provider) => ({
      provider,
      target: await voiceTarget(ctx, provider),
    })),
  )
  const choices = asked ? await choicesOf(ctx, known[0]!, publicUrl) : undefined
  const value: VoicesListed = {
    providers: known.map(({ provider, target }) => ({
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      ready: target.problem === null,
      problem: target.problem,
      in_use: inUse(target),
      set: chosen(provider),
      kept_voices: provider.voices ?? [],
    })),
    ...(choices ? { choices } : {}),
  }

  return answer(
    value,
    [
      ...(value.providers.length > 0
        ? value.providers.map(
            (one) =>
              `${one.name} (${one.id}): ${said(one.in_use)}${one.problem ? `; not ready: ${one.problem}` : ""}${
                one.kept_voices.length > 0
                  ? `; kept voices: ${one.kept_voices.map(shown).join(", ")}`
                  : ""
              }.`,
          )
        : [
            "No voice provider is set up. The owner adds one on Settings → Voice.",
          ]),
      ...(choices
        ? [
            `Models: ${
              choices.models
                .map(
                  (model) =>
                    `${shown(model)}${model.price ? `, ${model.price}` : ""}${model.turned_on === false ? ", not turned on in Orq" : ""}`,
                )
                .join("; ") || "none known"
            }.${choices.other_models ? " Another can be set by its id." : ""}${choices.models_problem ? ` ${choices.models_problem}` : ""}`,
            `Voices: ${choices.voices.map(shown).join("; ") || "none known"}.${choices.all_voices ? "" : " The provider may have others, set by their id."}${choices.voices_problem ? ` ${choices.voices_problem}` : ""}`,
          ]
        : []),
    ].join("\n"),
  )
}

const shown = ({ id, name }: { id: string; name: string }) =>
  id === name ? id : `${id} (${name})`

/** What the settings page offers for it: the same lists, asked the same way. */
async function choicesOf(
  ctx: VaultContext,
  { provider, target }: { provider: VoiceProvider; target: VoiceTarget },
  publicUrl: string,
): Promise<NonNullable<VoicesListed["choices"]>> {
  const mayAsk = checkRateLimit(
    `voice-choices:${ctx.vaultId}`,
    VOICE_LIST_RATE,
  ).allowed
  const wait = "PCP asked for these lists often just now. Wait a minute."
  const [orq, voices] = await Promise.all([
    target.listsAs !== "orq"
      ? null
      : mayAsk
        ? orqModels(ctx, { provider: provider.id })
        : { models: null, problem: wait },
    (mayAsk
      ? listVoices({ ctx, publicUrl }, provider.id)
      : Promise.reject(new PcpError("state", wait))
    ).then(
      (listed) => ({ ...listed, problem: null }),
      (error: unknown) => {
        // PCP's own words, never the provider's.
        const known = asVoiceError(error)
        if (!known) throw error
        return { voices: null, complete: false, problem: known.message }
      },
    ),
  ])

  return {
    models: orq?.models
      ? orq.models.map((model) => ({
          id: model.id,
          name: model.name,
          maker: model.provider,
          price: model.price,
          turned_on: model.on,
          acts_out_tone_tags: model.emotionTags,
        }))
      : target.models.map((model) => ({
          id: model.id,
          name: model.label,
          maker: null,
          price: null,
          turned_on: null,
          acts_out_tone_tags: model.emotion_tags,
        })),
    other_models: !VOICE_KIND_INFO[provider.kind].closed,
    models_problem: orq?.problem ?? null,
    voices: (
      voices.voices ??
      (provider.voices ?? []).map((voice) => ({
        ...voice,
        description: null,
        languages: [],
      }))
    ).flatMap(({ id, name, description, languages }) =>
      // A provider's list is untrusted: an id is saved and sent as it is.
      cleanLine(id, MAX_VOICE_ID_CHARS) === id
        ? [
            {
              id,
              name: visible(name, 100) || id,
              description: visible(description ?? "", 160) || null,
              languages,
            },
          ]
        : [],
    ),
    all_voices: voices.complete,
    voices_problem: voices.problem,
  }
}

/** Words of a provider's: on one line, only what shows on screen. */
const visible = (text: string, max: number) =>
  text
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, max)

// ---- Changing -----------------------------------------------------------------

async function change(
  ctx: VaultContext,
  { provider: asked, model, voice }: VoiceChoice & { provider: string },
): Promise<CallToolResult> {
  const provider = await named(ctx, asked)

  if (model === null) {
    const { defaultModel } = await voiceTarget(ctx, {
      ...provider,
      defaultModel: undefined,
    })
    if (!defaultModel) {
      throw invalid(
        "PCP has no choice of its own for this provider: name a model.",
      )
    }
  }

  const { was, now, voiceDropped } = await chooseVoice(ctx, provider.id, {
    model,
    voice,
  })
  const target = await voiceTarget(ctx, now)
  const value: VoiceChanged = {
    provider: { id: now.id, name: now.name },
    before: chosen(was),
    after: chosen(now),
    in_use: inUse(target),
  }

  return answer(
    value,
    [
      `${now.name} was set to ${settingShown(value.before)}; it is now set to ${settingShown(value.after)}. In use: ${said(value.in_use)}.`,
      ...(voiceDropped
        ? [
            `The voice "${was.defaultVoice}" is another maker's, so it was not kept with this model.`,
          ]
        : []),
      ...(value.in_use.voice
        ? []
        : [
            "No voice is set for this provider, so the app chooses one. It can only do that from voices it knows: if list_voices with this provider has none, name one the model has.",
          ]),
      ...(target.problem ? [`It cannot speak yet: ${target.problem}`] : []),
      "A phone in a call uses it from the next thing said, with no need to hang up; otherwise it counts from the next call. A provider, model or voice the owner chose in the app itself wins over this, and PCP does not see that choice: do not say that they hear the change until they do.",
    ].join("\n"),
  )
}

const settingShown = ({ model, voice }: ReturnType<typeof chosen>) =>
  `model ${model ?? "PCP's own choice"}, voice ${voice ?? "the app's choice"}`
