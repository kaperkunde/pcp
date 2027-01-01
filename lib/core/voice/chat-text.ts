import { MAX_SAY_CHARS, MAX_SHOW_LINKS } from "./limits"
import { openLink, type ShownLink } from "./show"
import { cleanSpoken } from "./turn-text"

/**
 * What a model writes, made into lines to say as it arrives: its reasoning
 * left out, whole sentences, and no markdown in them. Pure, and lenient:
 * nothing a model writes may end the answer.
 */

// ---- Reasoning --------------------------------------------------------------

const TAGS = ["think", "thinking", "thought", "reasoning"]
const OPEN = new RegExp(`<(${TAGS.join("|")})>`, "i")
const CLOSE = new RegExp(`</(${TAGS.join("|")})>`, "i")
/** The start of one of those tags, cut off at the end of what came so far. */
const PARTIAL = new RegExp(
  `<(?:/?(?:${TAGS.map((tag) =>
    tag.split("").reduceRight((rest, letter) => `(?:${letter}${rest})?`, ">?"),
  ).join("|")}))?$`,
  "i",
)

export type Thinking = {
  /** What is no reasoning of this piece, so far as can be told yet. */
  push(piece: string): { text: string; restart: boolean }
  /** The rest, once the answer is whole. */
  end(): string
}

/**
 * Takes `<think>…</think>` out of a stream, wherever its pieces are cut. Some
 * models leave out the first tag: all before a lone closing one was reasoning
 * too, which `restart` says, since part of it may have been passed on.
 */
export function withoutThinking(): Thinking {
  let held = ""
  let inside = false

  return {
    push(piece) {
      held += piece
      let text = ""
      let restart = false

      for (;;) {
        const close = CLOSE.exec(held)

        if (inside) {
          if (!close) {
            held = PARTIAL.exec(held)?.[0] ?? ""
            break
          }
          held = held.slice(close.index + close[0].length)
          inside = false
          continue
        }

        const open = OPEN.exec(held)

        if (close && (!open || close.index < open.index)) {
          text = ""
          restart = true
          held = held.slice(close.index + close[0].length)
          continue
        }
        if (open) {
          text += held.slice(0, open.index)
          held = held.slice(open.index + open[0].length)
          inside = true
          continue
        }

        const partial = PARTIAL.exec(held)?.[0] ?? ""
        text += held.slice(0, held.length - partial.length)
        held = partial
        break
      }

      return { text, restart }
    },
    end() {
      const rest = inside ? "" : held
      held = ""
      return rest
    },
  }
}

// ---- Sentences ---------------------------------------------------------------

export type Piece =
  { kind: "text"; text: string } | { kind: "code"; text: string }

const FENCE = /^ {0,3}(```+|~~~+)[^\n]*(?:\n|$)/
/** A sentence's end, with what closes after it, and the space that shows it. */
const END = /[.!?…]+["'”’)\]*_]*(?=\s)|[。！？]+/g
/** Words that end in a full stop in the middle of a sentence. */
const SHORT =
  /(?:^|[\s(])(?:\p{L}|e\.g|i\.e|etc|vs|approx|no|mr|mrs|ms|dr|prof|st|bijv|bv|d\.w\.z|o\.a|m\.a\.w|nr|ca|incl|excl|blz|dhr|mevr|drs|ir)\.$/iu
/** "1." at the start of a line numbers it. */
const NUMBER = /(?:^|\n)\s*\d{1,3}[.)]$/
/** No end in sight: cut at a pause, so that the voice has something to say. */
const MAX_PIECE_CHARS = 600

const openBracket = (text: string): boolean => {
  const last = text.lastIndexOf("[")
  return (
    last !== -1 &&
    !/^\[[^\]]*\](?!\()|^\[[^\]]*\]\([^)]*\)/.test(text.slice(last))
  )
}

function sentenceEnd(text: string): number {
  const newline = text.indexOf("\n")

  for (const { index, 0: mark } of text.matchAll(END)) {
    const at = index + mark.length
    if (newline !== -1 && newline < at) break
    const before = text.slice(0, at)
    if (SHORT.test(before) || NUMBER.test(before)) continue
    // Not within a link's label or address.
    if (openBracket(before)) continue
    return at
  }

  if (newline !== -1) return newline + 1
  if (text.length <= MAX_PIECE_CHARS) return -1

  const part = text.slice(0, MAX_PIECE_CHARS)
  const pause = Math.max(
    part.lastIndexOf(", "),
    part.lastIndexOf("; "),
    part.lastIndexOf(": "),
  )
  const space = part.lastIndexOf(" ")
  return pause > MAX_PIECE_CHARS / 2
    ? pause + 1
    : space > 0
      ? space
      : MAX_PIECE_CHARS
}

/** Cuts a stream into whole sentences or lines, and blocks of code. */
export function sentences() {
  let held = ""
  let lineStart = true

  const take = (whole: boolean): Piece[] => {
    const pieces: Piece[] = []

    while (held) {
      if (lineStart) {
        const fence = FENCE.exec(held)

        if (fence) {
          const body = held.slice(fence[0].length)
          const close = new RegExp(
            `^ {0,3}${fence[1]}[ \\t]*(?:\\n|$)`,
            "m",
          ).exec(body)
          // The closing line is whole only once something follows it.
          if (!whole && (!close || !close[0].endsWith("\n"))) break
          pieces.push({
            kind: "code",
            text: body.slice(0, close?.index ?? body.length).trimEnd(),
          })
          held = close ? body.slice(close.index + close[0].length) : ""
          continue
        }
        // It may yet become one.
        if (
          !whole &&
          /^ {0,3}(?:`{1,2}|~{1,2}|(?:```+|~~~+)[^\n]*)?$/.test(held)
        ) {
          break
        }
      }

      const end = sentenceEnd(held)
      if (end === -1 && !whole) break
      const text = end === -1 ? held : held.slice(0, end)
      held = end === -1 ? "" : held.slice(end)
      lineStart = text.endsWith("\n")
      // The space after a sentence is no line of its own.
      if (text.trim()) pieces.push({ kind: "text", text })
    }

    return pieces
  }

  return {
    push(text: string): Piece[] {
      held += text.replace(/\r\n?/g, "\n")
      return take(false)
    },
    end: (): Piece[] => take(true),
    /** Forgets what it holds (withoutThinking's `restart`). */
    clear() {
      held = ""
      lineStart = true
    },
  }
}

// ---- Words to say --------------------------------------------------------------

const PICTURE = /!\[([^\]]*)\]\([^)]*\)/g
const LINKED =
  /\[((?:[^[\]]|\[[^[\]]*\])+)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g
const ADDRESS = /<?\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]*_]>?/gi
const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi

/** One piece as plain words, and the links that were in it. */
export function plainWords(raw: string): { text: string; links: ShownLink[] } {
  const links: ShownLink[] = []
  const lines = raw.split("\n").flatMap((line) => {
    // A rule, and the line under a table's head.
    if (/^\s*(?:[-*_=]\s*){3,}$/.test(line) || /^[\s|:-]+$/.test(line)) {
      return []
    }
    return [
      line
        .replace(/^\s*(?:>\s?)+/, "")
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/\s+#+\s*$/, "")
        .replace(/^\s*[-*+•]\s+(?:\[[ xX]\]\s+)?/, "")
        .replace(/^\s*\|(.*)\|\s*$/, (_row, cells: string) =>
          cells
            .split("|")
            .map((cell) => cell.trim())
            .filter(Boolean)
            .join(", "),
        ),
    ]
  })
  const words = lines
    .join(" ")
    .replace(PICTURE, "$1")
    .replace(LINKED, (_all, label: string, address: string) => {
      links.push(...openLink(address, label.replace(/[[\]*_`]/g, "")))
      return label
    })
    .replace(ADDRESS, (written) => {
      const address = written.replace(/^<|>$/g, "")
      if (!URL.canParse(address)) return ""
      const { host } = new URL(address)
      links.push(...openLink(address, host))
      return host.replace(/^www\./, "")
    })
    .replace(TAG, " ")
    .replace(/(?<!\d)\*+(?=\S)|(?<=\S)\*+(?!\d)|~~+|`+/g, "")
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=$|[^\p{L}\p{N}])/gu, "$1")
    // No tag of a voice's (`[laughs]`, `[voice:…]`), nor a source's number.
    .replace(
      /\[(?:[a-z][a-z ,'-]{0,39}|\d{1,3}|(?:voice|model):[^\]]*)\]/gi,
      "",
    )
    .replace(/[[\]]/g, "")
    .replace(/\\([\\`*_{}()#+.!|>~-])/g, "$1")
    .replace(
      /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{20E3}]/gu,
      (each) => (/[©®™]/.test(each) ? each : ""),
    )
  const text = cleanSpoken(words)
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .trim()

  return {
    text: !/[\p{L}\p{N}]/u.test(text)
      ? ""
      : // A line that ends without a mark would run into the next one.
        raw.endsWith("\n") && /[\p{L}\p{N})"”’%]$/u.test(text)
        ? `${text}.`
        : text,
    links: [...new Map(links.map((link) => [link.url, link])).values()].slice(
      0,
      MAX_SHOW_LINKS,
    ),
  }
}

/** A text in parts a say can hold, cut at spaces. */
export function sayable(text: string, max = MAX_SAY_CHARS): string[] {
  const parts: string[] = []
  let rest = text

  while (rest.length > max) {
    const space = rest.lastIndexOf(" ", max)
    let at = space > max / 2 ? space : max
    // Never within a character that takes two.
    if (/[\uD800-\uDBFF]/.test(rest[at - 1]!)) at--
    parts.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }

  return rest ? [...parts, rest] : parts
}
