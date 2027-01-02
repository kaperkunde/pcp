import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "../context"
import { measured, type Spread, type TurnCounts } from "./measure"
import type { TuningChanged, TuningListed } from "./settings-tools"
import { changeTuning, readTuning, type TuningValue } from "./tuning"

/** An assistant's two tools for how voice calls are tuned (settings-server.ts). */

const MAX_LISTED_CHANGES = 50
const MAX_LISTED_DAYS = 30

const answer = (value: object, text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  structuredContent: value as Record<string, unknown>,
})

const seconds = (spread: Spread) =>
  spread
    ? `${(spread.middle / 1_000).toFixed(1)}/${(spread.slow / 1_000).toFixed(1)} s`
    : "not known"

const counted = (counts: TurnCounts) =>
  [
    `${counts.turns} turns`,
    `sent ${seconds(counts.wait_ms)} after the last word`,
    `answer there after ${seconds(counts.answer_ms)}, begun after ${seconds(counts.sound_ms)}`,
    `sent too early ${counts.cut_off === null ? "not known" : `${Math.round(counts.cut_off * 100)} %`}`,
  ].join(", ")

const shown = (one: TuningValue) =>
  `${one.name} (${one.of === "phone" ? "the phone's" : "PCP's"}): ${one.value} ${one.unit}, default ${one.default}, from ${one.min} to ${one.max}. ${one.label}.`

export async function listVoiceTuning(
  ctx: VaultContext,
): Promise<CallToolResult> {
  const [{ values, changes, measure }, { all, days }] = await Promise.all([
    readTuning(ctx),
    measured(ctx),
  ])
  const value: TuningListed = {
    values,
    changes: changes.slice(0, MAX_LISTED_CHANGES),
    measuring: measure,
    all,
    days: days.slice(0, MAX_LISTED_DAYS),
  }

  return answer(
    value,
    [
      ...values.map(shown),
      measure
        ? "The owner lets their calls be measured."
        : "The owner does not let their calls be measured now.",
      ...(all.turns > 0
        ? [
            `All together (middle/slowest tenth): ${counted(all)}.`,
            ...value.days.map((day) => `${day.day}: ${counted(day)}.`),
          ]
        : ["Nothing was measured yet."]),
    ].join("\n"),
  )
}

export async function changeVoiceTuning(
  ctx: VaultContext,
  { name, value }: { name: string; value: number | null },
): Promise<CallToolResult> {
  const { was, now } = await changeTuning(ctx, { [name]: value }, "assistant")
  const before = was.values.find((one) => one.name === name)!
  const after = now.values.find((one) => one.name === name)!
  const changed: TuningChanged = {
    name,
    before: before.value,
    after: after.value,
    default: after.default,
  }

  return answer(
    changed,
    `${after.label}: it was ${before.value} ${after.unit}, and is now ${after.value}. A call goes by it from the next turn.`,
  )
}
