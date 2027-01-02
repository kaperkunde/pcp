import { z } from "zod"

import type { VaultContext } from "../context"
import { invalid, PcpError } from "../errors"
import { getSetting, setSetting } from "../settings"
import { noteConfigChanged } from "./channel"
import { inTurn, parsed } from "./config"
import { MAX_PHONE_TUNING, MAX_TUNING_CHANGES } from "./limits"
import { cleanLine } from "./providers"
import {
  inRange,
  noteTuned,
  PCP_TUNING,
  type PcpTuning,
  TUNING_UNITS,
  type TuningDef,
} from "./tuning-values"

/**
 * The values a voice call goes by, all in one place: the vault's sealed
 * setting `voiceTuning`. PCP's own are tuning-values.ts; the phone's are the
 * ones its app announces, so an app with a new one needs no new PCP. Kept is
 * only what was set to something else than the default, so a better default
 * reaches everyone who left a value alone, and each change with what it was.
 * Nothing here is ever taken from what was said.
 *
 * Whether calls are measured (measure.ts) is here too: off until the owner
 * turns it on.
 */

const SETTING_TUNING = "voiceTuning"
/** line-config.ts; it held the two bars before they were values here. */
export const SETTING_LINES = "voiceLines"

export const TUNING_NAME = /^[a-z][a-z0-9_]{0,59}$/

const NUMBER = z.number().min(-1e9).max(1e9)
const DEF = z.object({
  name: z.string().regex(TUNING_NAME),
  label: z.string().min(1).max(200),
  help: z.string().max(600),
  unit: z.enum(TUNING_UNITS),
  default: NUMBER,
  min: NUMBER,
  max: NUMBER,
})

/** PUT /tuning: the values the app goes by, with what each is without PCP. */
export const PHONE_TUNING_BODY = z.object({
  values: z
    .array(
      DEF.extend({ help: DEF.shape.help.optional() }).refine(
        (def) => def.min <= def.default && def.default <= def.max,
        "The default is outside the range.",
      ),
    )
    .max(MAX_PHONE_TUNING),
})
export type PhoneTuningBody = z.infer<typeof PHONE_TUNING_BODY>

/** Who made a change: the owner on PCP's page, or an assistant's tool. */
export const TUNERS = ["owner", "assistant"] as const
export type Tuner = (typeof TUNERS)[number]

const CHANGE = z.object({
  name: z.string(),
  /** Null: the default. */
  from: z.number().nullable(),
  to: z.number().nullable(),
  at: z.string(),
  by: z.enum(TUNERS),
})
export type TuningChange = z.infer<typeof CHANGE>

const STORED = z.object({
  measure: z.boolean().catch(false),
  set: z.record(z.string(), z.number()).catch({}),
  phone: z.array(DEF).catch([]),
  /** The newest last. */
  changes: z.array(CHANGE).catch([]),
})
type Stored = z.infer<typeof STORED>

const OLD_BARS = z
  .object({
    phoneBar: z.number().optional().catch(undefined),
    modelBar: z.number().optional().catch(undefined),
  })
  .catch({})

async function read(ctx: VaultContext): Promise<Stored> {
  const raw = parsed(await getSetting(ctx, SETTING_TUNING))
  if (raw) return STORED.parse(raw)

  // Bars set before the first change here; a default was stored with them.
  const old = OLD_BARS.parse(parsed(await getSetting(ctx, SETTING_LINES)) ?? {})
  const set: Record<string, number> = {}
  for (const def of PCP_TUNING) {
    const value =
      def.name === "phone_bar"
        ? old.phoneBar
        : def.name === "model_bar"
          ? old.modelBar
          : undefined
    if (value !== undefined && value !== def.default) set[def.name] = value
  }
  return { measure: false, set, phone: [], changes: [] }
}

export type TuningValue = TuningDef & {
  /** Who goes by it: PCP, or the app on the phone. */
  of: "pcp" | "phone"
  value: number
}

export type Tuning = {
  /** Whether the owner lets their calls be measured. */
  measure: boolean
  values: TuningValue[]
  /** The newest first. */
  changes: TuningChange[]
  /** PCP's own, by their key in the code. */
  pcp: PcpTuning
  /** What the owner set of the phone's, by name: the app has the rest. */
  phone: Record<string, number>
}

function shown(ctx: VaultContext, stored: Stored): Tuning {
  const { measure, set, phone, changes } = stored
  const values = [
    ...PCP_TUNING.map((def) => ({ ...def, of: "pcp" as const })),
    ...phone.map((def) => ({ ...def, of: "phone" as const })),
  ].map((def) => ({
    ...def,
    value: inRange(def, set[def.name] ?? def.default),
  }))

  return {
    measure,
    values,
    changes: changes.toReversed(),
    pcp: noteTuned(ctx.vaultId, set),
    phone: Object.fromEntries(
      values
        .filter(({ of, name }) => of === "phone" && name in set)
        .map(({ name, value }) => [name, value]),
    ),
  }
}

export const readTuning = async (ctx: VaultContext): Promise<Tuning> =>
  shown(ctx, await read(ctx))

async function change(
  ctx: VaultContext,
  next: (was: Stored) => Stored,
): Promise<{ was: Tuning; now: Tuning }> {
  return inTurn(ctx, async () => {
    const stored = await read(ctx)
    const was = shown(ctx, stored)
    const changed = next(stored)
    await setSetting(ctx, SETTING_TUNING, JSON.stringify(changed))
    return { was, now: shown(ctx, changed) }
  })
}

/** Sets values by name; null is the default again. All of them, or none. */
export async function changeTuning(
  ctx: VaultContext,
  values: Readonly<Record<string, number | null>>,
  by: Tuner,
): Promise<{ was: Tuning; now: Tuning }> {
  const answer = await change(ctx, (stored) => {
    const defs = [...PCP_TUNING, ...stored.phone]
    const set = { ...stored.set }
    const changes = [...stored.changes]
    const at = new Date().toISOString()

    for (const [name, value] of Object.entries(values)) {
      const def = defs.find((one) => one.name === name)
      if (!def) {
        throw new PcpError("not_found", `There is no voice value "${name}".`)
      }
      if (value !== null && !(value >= def.min && value <= def.max)) {
        throw invalid(`${def.label}: from ${def.min} to ${def.max}.`)
      }
      // The default is left unset, so that a better one is followed.
      const to = value === def.default ? null : value
      const from = set[name] ?? null
      if (to === from) continue
      if (to === null) delete set[name]
      else set[name] = to
      changes.push({ name, from, to, at, by })
    }

    return { ...stored, set, changes: changes.slice(-MAX_TUNING_CHANGES) }
  })
  // A phone in a call reads them again.
  noteConfigChanged(ctx.vaultId, "voice")
  return answer
}

/** The owner's own choice, on PCP's page or by a request they approve. */
export async function setMeasuring(
  ctx: VaultContext,
  measure: boolean,
): Promise<void> {
  await change(ctx, (stored) => ({ ...stored, measure }))
  noteConfigChanged(ctx.vaultId, "voice")
}

/** What a phone is told: whether to measure, and which values were set. */
export const forPhone = ({ measure, phone }: Tuning) => ({
  measure,
  values: phone,
})

/**
 * The app says which values it goes by. They take the place of those it said
 * before; what the owner set of one it no longer has is kept and not used. One
 * called as PCP's own is not taken.
 */
export async function announceTuning(
  ctx: VaultContext,
  { values }: PhoneTuningBody,
): Promise<Tuning> {
  const taken = new Set(PCP_TUNING.map(({ name }) => name))
  const phone = values.flatMap((def): TuningDef[] => {
    if (taken.has(def.name)) return []
    taken.add(def.name)
    return [
      {
        ...def,
        label: cleanLine(def.label, 200) || def.name,
        help: cleanLine(def.help ?? "", 600) ?? "",
      },
    ]
  })
  const stored = await read(ctx)
  // Each start of the app says the same again.
  if (JSON.stringify(stored.phone) === JSON.stringify(phone)) {
    return shown(ctx, stored)
  }
  return (await change(ctx, (was) => ({ ...was, phone }))).now
}
