import { z } from "zod"

import type { VaultContext } from "../context"
import { getSetting, setSetting } from "../settings"
import { checkModel, readChatGateways, requireChatGateway } from "./chat-config"
import { CHAT_GATEWAY_ID } from "./chat-kinds"
import { inTurn, parsed } from "./config"
import { noteConfigChanged } from "./channel"
import { MAX_CHAT_MODEL_CHARS } from "./limits"
import {
  changeTuning,
  readTuning,
  SETTING_LINES,
  type Tuner,
  type Tuning,
} from "./tuning"

/**
 * What decides about a line that waits while the owner says more, in two
 * layers, each with a bar: how certain it has to be before its word counts.
 * The phone goes first (`phoneBar`, which it reads in `hello`); what it is not
 * certain of goes to a small, fast model at one of the owner's chat gateways
 * (`line-check.ts`), where they chose one: the vault's sealed setting
 * `voiceLines`. That choice is the owner's alone, since what is said in a call
 * then goes there; the bars are not, and are two of the values of tuning.ts.
 */

export type LineSettings = {
  /** The model that is asked; null: none, and only the phone decides. */
  check: { gatewayId: string; model: string } | null
  phoneBar: number
  modelBar: number
}

// Loose: bars from before tuning.ts stay until its first change.
const SCHEMA = z.looseObject({
  check: z
    .object({
      gatewayId: z.string().regex(CHAT_GATEWAY_ID),
      model: z.string().min(1).max(MAX_CHAT_MODEL_CHARS),
    })
    .nullable()
    .catch(null),
})

const readStored = async (ctx: VaultContext) =>
  SCHEMA.parse(parsed(await getSetting(ctx, SETTING_LINES)) ?? {})

const barsOf = ({ pcp: { phoneBar, modelBar } }: Tuning) => ({
  phoneBar,
  modelBar,
})

export async function readLineSettings(
  ctx: VaultContext,
): Promise<LineSettings> {
  const { check } = await readStored(ctx)
  const bars = barsOf(await readTuning(ctx))
  if (!check) return { check, ...bars }

  // The gateway may have been removed since.
  const there = (await readChatGateways(ctx)).some(
    ({ id }) => id === check.gatewayId,
  )
  return { check: there ? check : null, ...bars }
}

/** The owner's own choice of who is asked; no gateway turns it off. */
export async function chooseLineModel(
  ctx: VaultContext,
  { gatewayId, model }: { gatewayId: string; model: string },
): Promise<void> {
  if (gatewayId) await requireChatGateway(ctx, gatewayId)
  const check = gatewayId ? { gatewayId, model: checkModel(model) } : null
  await inTurn(ctx, async () => {
    const was = await readStored(ctx)
    await setSetting(ctx, SETTING_LINES, JSON.stringify({ ...was, check }))
  })
  noteConfigChanged(ctx.vaultId, "voice")
}

type Bars = { phoneBar: number; modelBar: number }

export async function changeLineBars(
  ctx: VaultContext,
  { phoneBar, modelBar }: Partial<Bars>,
  by: Tuner,
): Promise<{ was: Bars; now: Bars }> {
  const { was, now } = await changeTuning(
    ctx,
    {
      ...(phoneBar === undefined ? {} : { phone_bar: phoneBar }),
      ...(modelBar === undefined ? {} : { model_bar: modelBar }),
    },
    by,
  )
  return { was: barsOf(was), now: barsOf(now) }
}
