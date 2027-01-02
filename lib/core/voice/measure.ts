import { z } from "zod"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, keyedHash } from "../crypto"
import { db } from "../db"
import { newId } from "../ids"
import type { Channel } from "./channel"
import {
  MAX_COUNTED_TURNS,
  MAX_MEASURED_MS,
  MAX_MEASURED_TURNS,
  MAX_PHONE_TUNING,
} from "./limits"
import { readTuning, TUNING_NAME } from "./tuning"
import type { KeptTurn, TurnBody } from "./turns"

/**
 * How the turns of the owner's calls went, to tune the values of tuning.ts by:
 * only while they let them be measured (`measure`), and in numbers, marks from
 * closed lists and names of values. Never a word of what was said, nor
 * anything worked out from it that could be read back: the phone, which has
 * the words, says at most that the owner repeated themselves.
 *
 * Two tell of a turn, each by its own clock, and both are kept: PCP, of what
 * passes through it (how long until an answer came and began, and what became
 * of a line that waited), and the phone, of what only it knows (when the owner
 * stopped talking, what made it take the turn). A row is there as long as the
 * request log is, and goes with its conversation. It stays in this PCP.
 */

const took = z.number().int().min(0).max(MAX_MEASURED_MS)

/** What the owner did that says a turn went wrong, as the phone heard it. */
export const TURN_SIGNALS = [
  /** They said the same again. */
  "repeated",
  /** They asked whether anyone is there. */
  "asked_if_there",
  /** They corrected or stopped the line they had just heard. */
  "corrected",
  /** A line the phone said itself did not fit. */
  "phone_line_misfit",
] as const

const PHONE_FACTS = z.object({
  /** When it was sent, by the phone's clock; the others count from it. */
  sent_at: z.iso.datetime({ offset: true }).optional(),
  /** From the end of their speech until it was sent. */
  wait_ms: took.optional(),
  /** What decided that they were done, by the app's own name for it. */
  ended_by: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/)
    .optional(),
  /** They went on right after: it was sent too early. */
  cut_off: z.boolean().optional(),
  /** Until the phone had the answer, and until it began to play. */
  answer_ms: took.optional(),
  sound_ms: took.optional(),
  /** Until they heard anything at all, a line of the phone's own included. */
  first_sound_ms: took.optional(),
  signals: z.array(z.enum(TURN_SIGNALS)).max(TURN_SIGNALS.length).optional(),
  /** The values it went by, where they may differ from turn to turn. */
  values: z
    .record(z.string().regex(TUNING_NAME), z.number().min(-1e9).max(1e9))
    .refine((values) => Object.keys(values).length <= MAX_PHONE_TUNING)
    .optional(),
})

/** POST /conversations/{voice_id}/measurements. */
export const MEASUREMENTS_BODY = z.object({
  turns: z
    .array(PHONE_FACTS.extend({ n: z.number().int().min(1).max(1_000_000) }))
    .min(1)
    .max(MAX_MEASURED_TURNS),
})
export type MeasurementsBody = z.infer<typeof MEASUREMENTS_BODY>

const LINE = z.object({
  /** What decided about it; "none": PCP's fixed rules. */
  layer: z.enum(["phone", "model", "none"]),
  /** "passed_on": it was not certain enough, and the next one decided. */
  result: z.enum(["kept", "dropped", "passed_on", "cut_off"]),
  certainty: z.number().nullable(),
  ms: z.number().nullable(),
})
export type MeasuredLine = z.infer<typeof LINE>

const MAX_LINES = 20
const ROW = z.object({
  phone: PHONE_FACTS.catch({}),
  pcp: z
    .object({
      answer_ms: z.number().optional(),
      sound_ms: z.number().optional(),
      lines: z.array(LINE).optional(),
    })
    .catch({}),
})
type Row = z.infer<typeof ROW>

// ---- Writing ------------------------------------------------------------------

const WRITING = Symbol.for("pcp.voice-measuring")

/** A vault's writes, one after the other: each adds to what is there. */
function inOrder<T>(vaultId: string, run: () => Promise<T>): Promise<T> {
  const holder = globalThis as unknown as {
    [WRITING]?: Map<string, Promise<unknown>>
  }
  const writing = (holder[WRITING] ??= new Map())
  const mine = (writing.get(vaultId) ?? Promise.resolve()).then(run)
  const settled = mine.then(
    () => {},
    () => {},
  )
  writing.set(vaultId, settled)
  void settled.then(() => {
    if (writing.get(vaultId) === settled) writing.delete(vaultId)
  })
  return mine
}

const aad = (id: string) => `voice_turn:${id}`
const voiceKey = (ctx: VaultContext, voiceId: string) =>
  keyedHash(ctx.dek, "pcp voice turns", voiceId)
const opened = (ctx: VaultContext, row: { id: string; sealed: Uint8Array }) =>
  ROW.parse(
    JSON.parse(decryptString(ctx.dek, Buffer.from(row.sealed), aad(row.id))),
  )

async function add(
  ctx: VaultContext,
  channel: Channel,
  turns: Array<{ n: number; next: (was: Row) => Row }>,
): Promise<number> {
  return inOrder(ctx.vaultId, async () => {
    if (channel.deleted || !(await readTuning(ctx)).measure) return 0
    const key = voiceKey(ctx, channel.voiceId)

    for (const { n, next } of turns) {
      const where = {
        vaultId_voiceKey_n: { vaultId: ctx.vaultId, voiceKey: key, n },
      }
      const found = await db().voiceTurn.findUnique({ where })
      const id = found?.id ?? newId()
      const row = next(found ? opened(ctx, found) : { phone: {}, pcp: {} })
      const sealed = asBytes(
        encryptString(ctx.dek, JSON.stringify(row), aad(id)),
      )
      await db().voiceTurn.upsert({
        where,
        create: { id, vaultId: ctx.vaultId, voiceKey: key, n, sealed },
        update: { sealed },
      })
    }
    return turns.length
  })
}

/** The phone's own; what it says later of a turn is added to it. */
export const addMeasurements = (
  ctx: VaultContext,
  channel: Channel,
  { turns }: MeasurementsBody,
): Promise<number> =>
  add(
    ctx,
    channel,
    turns.map(({ n, ...facts }) => ({
      n,
      next: (was) => ({ ...was, phone: { ...was.phone, ...facts } }),
    })),
  )

/** PCP's own: the call never waits for it, and it never fails one. */
function note(
  ctx: VaultContext,
  channel: Channel,
  n: number,
  next: (was: Row["pcp"]) => Row["pcp"],
): void {
  void add(ctx, channel, [
    { n, next: (was) => ({ ...was, pcp: next(was.pcp) }) },
  ]).catch((error) => console.error("[voice] a turn was not measured", error))
}

/** What became of a line that waited as the owner said turn `n`. */
export function noteLine(
  ctx: VaultContext,
  channel: Channel,
  n: number,
  line: MeasuredLine,
): void {
  note(ctx, channel, n, (was) => ({
    ...was,
    lines: [...(was.lines ?? []), line].slice(-MAX_LINES),
  }))
}

/**
 * A turn PCP had not seen before was taken in. `posted` is what the phone
 * sent, with its verdict also where that was below `bar`; `decided`: a model
 * settled what became of the lines that waited (line-check.ts notes that).
 */
export function noteTurn(
  ctx: VaultContext,
  channel: Channel,
  posted: TurnBody,
  turn: KeptTurn,
  { bar, decided }: { bar: number; decided: boolean },
): void {
  // After words that change nothing they still wait for the same answer.
  if (turn.heard && !turn.handled_locally && !turn.changes_nothing) {
    channel.measuring = { n: turn.n, since: Date.now(), sayId: null }
  }
  if (posted.interrupted) {
    noteLine(ctx, channel, turn.n, {
      layer: "none",
      result: "cut_off",
      certainty: null,
      ms: null,
    })
  }

  const { waiting } = posted
  const certain = waiting ? waiting.certainty >= bar : false
  if (waiting) {
    noteLine(ctx, channel, turn.n, {
      layer: "phone",
      result: !certain
        ? "passed_on"
        : waiting.verdict === "keep"
          ? "kept"
          : "dropped",
      certainty: waiting.certainty,
      ms: waiting.ms ?? null,
    })
  }
  // Given back since nobody was certain.
  if (turn.not_said && !certain && !decided) {
    noteLine(ctx, channel, turn.n, {
      layer: "none",
      result: "dropped",
      certainty: null,
      ms: null,
    })
  }
}

/** The session said something: the answer to the newest turn, if it had none. */
export function noteAnswer(
  ctx: VaultContext,
  channel: Channel,
  sayId: string,
): void {
  const { measuring } = channel
  if (!measuring || measuring.sayId) return
  measuring.sayId = sayId
  const ms = Date.now() - measuring.since
  if (ms > MAX_MEASURED_MS) return
  note(ctx, channel, measuring.n, (was) => ({ ...was, answer_ms: ms }))
}

/** The phone began to say a line. */
export function noteSound(
  ctx: VaultContext,
  channel: Channel,
  sayId: string,
): void {
  const { measuring } = channel
  if (!measuring || measuring.sayId !== sayId) return
  channel.measuring = null
  const ms = Date.now() - measuring.since
  if (ms > MAX_MEASURED_MS) return
  note(ctx, channel, measuring.n, (was) => ({ ...was, sound_ms: ms }))
}

// ---- Deleting -----------------------------------------------------------------

/** All that was measured, or that of one conversation. */
export const deleteMeasured = (
  ctx: VaultContext,
  voiceId?: string,
): Promise<number> =>
  inOrder(ctx.vaultId, async () => {
    const { count } = await db().voiceTurn.deleteMany({
      where: {
        vaultId: ctx.vaultId,
        ...(voiceId === undefined ? {} : { voiceKey: voiceKey(ctx, voiceId) }),
      },
    })
    return count
  })

/** The cleanup's: as old as a day of the request log that goes. */
export async function pruneMeasured(
  keepDays: number,
  now = new Date(),
): Promise<number> {
  const { count } = await db().voiceTurn.deleteMany({
    where: { at: { lt: new Date(now.getTime() - keepDays * 86_400_000) } },
  })
  return count
}

// ---- The numbers over time ------------------------------------------------------

/** The middle one, and the one a tenth is slower than; null: none known. */
export type Spread = { middle: number; slow: number } | null

function spread(values: Array<number | undefined>): Spread {
  const sorted = values
    .filter((value) => value !== undefined)
    .sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const at = (part: number) => sorted[Math.floor((sorted.length - 1) * part)]!
  return { middle: at(0.5), slow: at(0.9) }
}

const tally = <K extends string>(keys: K[]): Partial<Record<K, number>> => {
  const counts: Partial<Record<K, number>> = {}
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1
  return counts
}

function countTurns(rows: Row[]) {
  const phones = rows.map(({ phone }) => phone)
  const lines = rows.flatMap(({ pcp }) => pcp.lines ?? [])
  const known = phones.filter(({ cut_off }) => cut_off !== undefined)

  return {
    turns: rows.length,
    /** Their last word until it was sent. */
    wait_ms: spread(phones.map(({ wait_ms }) => wait_ms)),
    /** From there until the answer was there, and until it began. */
    answer_ms: spread(
      rows.map(({ phone, pcp }) => phone.answer_ms ?? pcp.answer_ms),
    ),
    sound_ms: spread(
      rows.map(({ phone, pcp }) => phone.sound_ms ?? pcp.sound_ms),
    ),
    first_sound_ms: spread(phones.map((phone) => phone.first_sound_ms)),
    /** The share sent too early, of the turns the phone said that of. */
    cut_off:
      known.length > 0
        ? known.filter(({ cut_off }) => cut_off).length / known.length
        : null,
    ended_by: tally(phones.flatMap(({ ended_by }) => ended_by ?? [])) as Record<
      string,
      number
    >,
    signals: tally(phones.flatMap(({ signals }) => signals ?? [])) as Record<
      string,
      number
    >,
    lines: (["phone", "model", "none"] as const).flatMap((layer) => {
      const own = lines.filter((line) => line.layer === layer)
      if (own.length === 0) return []
      return [
        {
          layer,
          ...tally(own.map(({ result }) => result)),
          certainty: spread(own.map((line) => line.certainty ?? undefined)),
          ms: spread(own.map((line) => line.ms ?? undefined)),
        },
      ]
    }),
  }
}

export type TurnCounts = ReturnType<typeof countTurns>

/** All of it together, and by day (UTC), the newest first. */
export async function measured(
  ctx: VaultContext,
): Promise<{ all: TurnCounts; days: Array<TurnCounts & { day: string }> }> {
  const rows = await inOrder(ctx.vaultId, () =>
    db().voiceTurn.findMany({
      where: { vaultId: ctx.vaultId },
      orderBy: { at: "desc" },
      take: MAX_COUNTED_TURNS,
      select: { id: true, at: true, sealed: true },
    }),
  )
  const all: Row[] = []
  const days = new Map<string, Row[]>()

  for (const row of rows) {
    const facts = opened(ctx, row)
    const day = row.at.toISOString().slice(0, 10)
    all.push(facts)
    const own = days.get(day)
    if (own) own.push(facts)
    else days.set(day, [facts])
  }

  return {
    all: countTurns(all),
    days: [...days].map(([day, own]) => ({ day, ...countTurns(own) })),
  }
}
