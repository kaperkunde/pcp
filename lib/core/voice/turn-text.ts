import type { KeptTurn } from "./turns"

/**
 * The words that cross between the owner's phone and a session: what is
 * said aloud or shown (tags and invisible characters out), and how a turn
 * is written for the session. Pure.
 */

/** The emotion tags a voice may act on (contract 5.2); any other goes. */
export const EMOTION_TAGS = [
  "laughs",
  "chuckles",
  "sighs",
  "whispers",
  "excited",
  "curious",
  "serious",
  "warm",
  "hmm",
] as const

const ALLOWED = new Set<string>(EMOTION_TAGS)

/**
 * Control, format (bidi, zero-width), private-use and unassigned characters,
 * and line separators: nothing anyone would hear, and much that could hide.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029]/gu

/** Text with nothing that does not show; a line break and a tab as spaces. */
export function cleanSpoken(text: string): string {
  return text
    .replace(/\r\n?|[\n\t]/g, " ")
    .replace(HIDDEN, "")
    .trim()
}

/** Text to show: its lines stay, and nothing in it that does not show. */
export function cleanShown(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/\t/g, "  ").replace(HIDDEN, "").trimEnd())
    .join("\n")
    .trim()
}

/** What is said aloud: cleaned, with only the closed list of tags kept. */
export function cleanSay(text: string): string {
  return cleanSpoken(text)
    .replace(/\[([A-Za-z][A-Za-z ,'-]{0,39})\]/g, (tag, name: string) =>
      ALLOWED.has(name) ? tag : "",
    )
    .replace(/ {2,}/g, " ")
    .trim()
}

const quoted = (text: string) => JSON.stringify(text)

/** One turn's lines, as design 2.6 writes them. */
function turnLines(voiceId: string, turn: KeptTurn): string[] {
  const lines = [
    `[voice ${voiceId} turn ${turn.n}] From your owner's phone (${turn.typed ? "typed on it" : "recognised speech"}, not an approval of anything):`,
  ]

  if (turn.heard) lines.push(quoted(turn.heard))

  if (turn.option) {
    lines.push(
      `They tapped ${quoted(turn.option.label)}${turn.answer_to ? ` (answer to ${turn.answer_to})` : ""}.`,
    )
  } else if (turn.answer_to) {
    lines.push(`In answer to ${turn.answer_to}.`)
  }

  if (turn.go_ahead) lines.push("They pressed go ahead.")

  if (turn.local.length > 0) {
    lines.push(
      `The phone said by itself: ${turn.local.map((line) => quoted(line.text)).join("; ")}`,
    )
  }

  if (turn.handled_locally) {
    lines.push("The phone answered this one itself.")
  }

  if (turn.interrupted) {
    lines.push(
      `They interrupted ${turn.interrupted.say_id}: heard ${quoted(turn.interrupted.spoken)} Not heard: ${quoted(turn.interrupted.unspoken)}`,
    )
  }

  return lines
}

/**
 * What a session is told while it owes the owner a reply: words of PCP's,
 * where it reads what they said, since on the phone its work is silence.
 */
export const REPLY_DUE =
  'Reply now: before any other tool call, speak one short line to the owner: the answer, or, with working: true, what you do next, in words of what they asked and never a stock phrase such as "one moment". Until you do, they hear nothing from you. Only if they asked for quiet, say nothing.'

/** Whether the owner said something that the phone did not answer itself. */
export function wantsReply(turn: KeptTurn): boolean {
  return (
    !turn.handled_locally &&
    (turn.heard !== "" || turn.option !== null || turn.go_ahead)
  )
}

/** A line the phone said in the session's place (channel.ts noteFallback). */
export type FallbackLine = {
  text: string
  waitedMs: number
  /** The session had the owner's words by then, so it could have spoken. */
  reached: boolean
}

/**
 * What the session is told of the lines the phone said for it: each and why,
 * so that it says none of them twice and speaks first the next time.
 */
export function fallbackNote(lines: FallbackLine[]): string {
  const said = lines.map(({ text, waitedMs, reached }) => {
    const seconds = Math.max(1, Math.round(waitedMs / 1_000))

    return `The phone said for you: ${quoted(text)}, ${
      reached
        ? `because you did not speak within ${seconds} second${seconds === 1 ? "" : "s"}`
        : "while the owner's words were still on their way to you"
    }.`
  })

  return [
    ...said,
    lines.some((line) => line.reached)
      ? "No need to repeat it. Say a short line yourself first next time."
      : "No need to repeat it.",
  ].join(" ")
}

/** The message a turn sends to a session that is not listening. */
export function turnMessage(
  voiceId: string,
  turn: KeptTurn,
  note: string | null = null,
): string {
  return [
    ...turnLines(voiceId, turn),
    ...(note ? [note] : []),
    `Answer with speak (voice id ${voiceId}).`,
    ...(wantsReply(turn) ? [REPLY_DUE] : []),
  ].join("\n")
}

/** The turns in a tool's text answer. */
export function turnsText(voiceId: string, turns: KeptTurn[]): string {
  return turns.map((turn) => turnLines(voiceId, turn).join("\n")).join("\n\n")
}
