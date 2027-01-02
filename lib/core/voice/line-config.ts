import { z } from "zod"

import type { VaultContext } from "../context"
import { invalid } from "../errors"
import { getSetting, setSetting } from "../settings"
import { checkModel, readChatGateways, requireChatGateway } from "./chat-config"
import { CHAT_GATEWAY_ID } from "./chat-kinds"
import { inTurn, parsed } from "./config"
import { noteConfigChanged } from "./channel"
import { DEFAULT_BARS, MAX_BAR, MIN_BAR } from "./line-bars"
import { MAX_CHAT_MODEL_CHARS } from "./limits"

/**
 * What decides about a line that waits while the owner says more, the vault's
 * sealed setting `voiceLines`. Two layers, each with a bar: how certain it has
 * to be before its word counts. The phone goes first (`phoneBar`, which it
 * reads in `hello`); what it is not certain of goes to a small, fast model at
 * one of the owner's chat gateways (`line-check.ts`), where they chose one.
 * That choice is the owner's alone, since what is said in a call then goes
 * there; the bars are not.
 */

const SETTING_LINES = "voiceLines"

export type LineSettings = {
  /** The model that is asked; null: none, and only the phone decides. */
  check: { gatewayId: string; model: string } | null
  phoneBar: number
  modelBar: number
}

const bar = (fallback: number) =>
  z.number().min(MIN_BAR).max(MAX_BAR).catch(fallback)

const SCHEMA = z.object({
  check: z
    .object({
      gatewayId: z.string().regex(CHAT_GATEWAY_ID),
      model: z.string().min(1).max(MAX_CHAT_MODEL_CHARS),
    })
    .nullable()
    .catch(null),
  phoneBar: bar(DEFAULT_BARS.phoneBar),
  modelBar: bar(DEFAULT_BARS.modelBar),
})

export async function readLineSettings(
  ctx: VaultContext,
): Promise<LineSettings> {
  const lines = SCHEMA.parse(parsed(await getSetting(ctx, SETTING_LINES)) ?? {})
  if (!lines.check) return lines

  // The gateway may have been removed since.
  const { gatewayId } = lines.check
  const there = (await readChatGateways(ctx)).some(({ id }) => id === gatewayId)
  return there ? lines : { ...lines, check: null }
}

async function change(
  ctx: VaultContext,
  next: (was: LineSettings) => LineSettings,
): Promise<{ was: LineSettings; now: LineSettings }> {
  const answer = await inTurn(ctx, async () => {
    const was = await readLineSettings(ctx)
    const now = next(was)
    await setSetting(ctx, SETTING_LINES, JSON.stringify(now))
    return { was, now }
  })
  noteConfigChanged(ctx.vaultId, "voice")
  return answer
}

/** The owner's own choice of who is asked; no gateway turns it off. */
export async function chooseLineModel(
  ctx: VaultContext,
  { gatewayId, model }: { gatewayId: string; model: string },
): Promise<void> {
  if (gatewayId) await requireChatGateway(ctx, gatewayId)
  const check = gatewayId ? { gatewayId, model: checkModel(model) } : null
  await change(ctx, (was) => ({ ...was, check }))
}

export function changeLineBars(
  ctx: VaultContext,
  bars: { phoneBar?: number; modelBar?: number },
): Promise<{ was: LineSettings; now: LineSettings }> {
  for (const value of [bars.phoneBar, bars.modelBar]) {
    if (value !== undefined && !(value >= MIN_BAR && value <= MAX_BAR)) {
      throw invalid(`A bar is from ${MIN_BAR} to ${MAX_BAR}.`)
    }
  }
  return change(ctx, (was) => ({
    ...was,
    phoneBar: bars.phoneBar ?? was.phoneBar,
    modelBar: bars.modelBar ?? was.modelBar,
  }))
}
