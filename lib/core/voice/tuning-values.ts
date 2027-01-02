import {
  CALLED_TOGETHER_MS,
  BACKGROUND_AFTER_MS,
  CHAT_CONTEXT_WAIT_MS,
  COMPACTION_CHECK_EVERY_MS,
  COMPACTION_CHECK_WAIT_MS,
  CROSSED_LINE_MS,
  EARLY_ANSWER_AFTER_MS,
  FALLBACK_AFTER_MS,
  KEPT_LINE_AFTER_MS,
  LINE_CHECK_MS,
  MESSAGE_READ_AFTER_MS,
} from "./limits"
import { DEFAULT_BARS, MAX_BAR, MIN_BAR } from "./line-bars"

/**
 * Every value of PCP's own that decides how a voice call feels: how certain
 * something has to be, and how long PCP waits. Each has its name, what it is
 * by default and the range it may be set in; tuning.ts keeps what the owner
 * set and what it was before. The phone's own are beside them there, as the
 * app names them.
 *
 * A better default found by tuning goes here, as a value and nothing else: it
 * is then everyone's who never set that value themselves.
 *
 * What a call may hold, and how long PCP waits for a service that may be down,
 * are no tuning: those bounds stay in limits.ts.
 */

export const TUNING_UNITS = ["ms", "s", "share", "count", "factor"] as const

export type TuningDef = {
  name: string
  label: string
  /** What a higher value does; empty where the app gave none. */
  help: string
  unit: (typeof TUNING_UNITS)[number]
  default: number
  min: number
  max: number
}

const ms = (
  name: string,
  label: string,
  help: string,
  value: number,
  [min, max]: [number, number],
) => ({ name, label, help, unit: "ms" as const, default: value, min, max })

const bar = (name: string, label: string, help: string, value: number) => ({
  name,
  label,
  help,
  unit: "share" as const,
  default: value,
  min: MIN_BAR,
  max: MAX_BAR,
})

const DEFS = {
  phoneBar: bar(
    "phone_bar",
    "Your phone decides about a waiting answer",
    "How certain it has to be. Higher: it decides less often by itself.",
    DEFAULT_BARS.phoneBar,
  ),
  modelBar: bar(
    "model_bar",
    "The fast model decides about a waiting answer",
    "How certain it has to be. Higher: more answers go back to the assistant.",
    DEFAULT_BARS.modelBar,
  ),
  lineCheckMs: ms(
    "line_check_ms",
    "Time for the fast model to decide",
    "You wait for it. A later decision counts for nothing.",
    LINE_CHECK_MS,
    [300, 3_000],
  ),
  keptLineMs: ms(
    "kept_line_ms",
    "A held back answer is said after all",
    "After this long, if the assistant says nothing in its place.",
    KEPT_LINE_AFTER_MS,
    [3_000, 30_000],
  ),
  crossedLineMs: ms(
    "crossed_line_ms",
    "An answer crossed your words",
    "One sent at most this long before you spoke, and not begun, is taken back.",
    CROSSED_LINE_MS,
    [1_000, 15_000],
  ),
  calledTogetherMs: ms(
    "called_together_ms",
    "An answer is too soon to know your words",
    "One said within this time after the assistant got them was written before.",
    CALLED_TOGETHER_MS,
    [50, 1_000],
  ),
  messageReadMs: ms(
    "message_read_ms",
    "An answer is too soon to know your message",
    "The same for words that went to the assistant as a message.",
    MESSAGE_READ_AFTER_MS,
    [200, 5_000],
  ),
  fallbackMs: ms(
    "fallback_ms",
    "Your phone fills a silence",
    "How long the assistant may be silent before your phone says a line itself.",
    FALLBACK_AFTER_MS,
    [1_000, 10_000],
  ),
  earlyAnswerMs: ms(
    "early_answer_ms",
    "Calls at PCP make room for your words",
    "How long after you spoke a busy assistant's open calls answer early.",
    EARLY_ANSWER_AFTER_MS,
    [100, 3_000],
  ),
  backgroundFirstMs: ms(
    "background_first_ms",
    "Work moves to the background",
    "How long after you spoke a busy assistant's work is first moved aside.",
    BACKGROUND_AFTER_MS[0]!,
    [500, 5_000],
  ),
  backgroundSecondMs: ms(
    "background_second_ms",
    "Work moves to the background, second try",
    "If the assistant is still silent.",
    BACKGROUND_AFTER_MS[1]!,
    [5_000, 12_000],
  ),
  backgroundThirdMs: ms(
    "background_third_ms",
    "Work moves to the background, last try",
    "If the assistant is still silent.",
    BACKGROUND_AFTER_MS[2]!,
    [12_000, 60_000],
  ),
  compactionEveryMs: ms(
    "compaction_every_ms",
    "How often PCP looks at the assistant's memory of the call",
    "It looks as you speak, at most once in this time.",
    COMPACTION_CHECK_EVERY_MS,
    [5_000, 120_000],
  ),
  compactionWaitMs: ms(
    "compaction_wait_ms",
    "Time for that look",
    "Your words wait for it at most this long.",
    COMPACTION_CHECK_WAIT_MS,
    [200, 5_000],
  ),
  chatContextMs: ms(
    "chat_context_ms",
    "Time to learn how much a chat's model reads",
    "The answer in a plain chat waits for it at most this long.",
    CHAT_CONTEXT_WAIT_MS,
    [200, 5_000],
  ),
} satisfies Record<string, TuningDef>

export type PcpTuningKey = keyof typeof DEFS
export type PcpTuning = Record<PcpTuningKey, number>

const ENTRIES = Object.entries(DEFS) as Array<[PcpTuningKey, TuningDef]>

export const PCP_TUNING: readonly TuningDef[] = ENTRIES.map(([, def]) => def)

/** A value as the owner reads and types it: seconds and percents. */
const SHOWN_AS: Partial<Record<TuningDef["unit"], [number, string]>> = {
  ms: [1 / 1_000, "s"],
  share: [100, "%"],
}
const tidy = (value: number) => Math.round(value * 1e6) / 1e6
export const shownUnit = ({ unit }: TuningDef): string =>
  SHOWN_AS[unit]?.[1] ?? (unit === "s" ? "s" : "")
export const toShown = ({ unit }: TuningDef, value: number): number =>
  tidy(value * (SHOWN_AS[unit]?.[0] ?? 1))
export const fromShown = ({ unit }: TuningDef, value: number): number =>
  tidy(value / (SHOWN_AS[unit]?.[0] ?? 1))

export const inRange = (def: TuningDef, value: number): number =>
  Math.min(def.max, Math.max(def.min, value))

/** What PCP goes by, from the values the owner set, by name. */
export const pcpTuning = (set: Readonly<Record<string, number>>): PcpTuning =>
  Object.fromEntries(
    ENTRIES.map(([key, def]) => [
      key,
      inRange(def, set[def.name] ?? def.default),
    ]),
  ) as PcpTuning

// ---- As they are now ---------------------------------------------------------

/**
 * A call's channel knows no database (channel.ts), so what a vault's values
 * are is kept here as they are read and written (tuning.ts): every turn reads
 * them. On globalThis, since the routes are bundled apart.
 */
const STATE = Symbol.for("pcp.voice-tuning")
const DEFAULTS = pcpTuning({})

function known(): Map<string, PcpTuning> {
  const holder = globalThis as unknown as { [STATE]?: Map<string, PcpTuning> }
  return (holder[STATE] ??= new Map())
}

export const tunedNow = (vaultId: string): PcpTuning =>
  known().get(vaultId) ?? DEFAULTS

export function noteTuned(
  vaultId: string,
  set: Readonly<Record<string, number>>,
): PcpTuning {
  const values = pcpTuning(set)
  known().set(vaultId, values)
  return values
}

/** Tests: the defaults again. */
export function forgetTuned(): void {
  known().clear()
}
