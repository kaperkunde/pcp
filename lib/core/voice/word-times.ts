/**
 * Word times of a self-hosted voice, on the words as they were written. A
 * voice says when it spoke each word of the text as it reads it aloud
 * ("$5" as "five dollars", "don't" maybe as "do" and "n't"); the phone shows
 * the text it sent. Spoken words are matched to written ones in order, as
 * they arrive; written words with no match share the time of the spoken
 * ones between their neighbours. Pure.
 */

export type SpokenWord = { word: string; s: number; e: number }
export type WordTime = { w: string; s: number; e: number }

/** How far ahead a spoken word is looked for before it counts as unwritten. */
const LOOKAHEAD = 4

function bare(word: string): string {
  return word
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
}

export class WordAligner {
  private readonly words: Array<{ w: string; bare: string }>
  private at = 0
  /** Spoken since the last match, and written nowhere yet. */
  private open: { s: number; e: number } | null = null
  /** The start of the next written word, spoken in parts. */
  private part = ""
  private last = 0

  constructor(text: string) {
    this.words = text
      .split(/\s+/)
      .map((w) => ({ w, bare: bare(w) }))
      .filter((word) => word.bare)
  }

  add(spoken: SpokenWord[]): WordTime[] {
    const out: WordTime[] = []

    for (const { word, s, e } of spoken) {
      const heard = bare(word)
      const next = this.words[this.at]
      if (!heard) continue

      if (next && next.bare.startsWith(this.part + heard)) {
        this.part += heard
        this.hear(s, e)
        if (this.part === next.bare) out.push(...this.close(1))
        continue
      }

      const skipped = this.words
        .slice(this.at, this.at + LOOKAHEAD + 1)
        .findIndex((each, index) => index > 0 && each.bare === heard)

      if (skipped > 0) {
        out.push(...this.close(skipped))
        this.hear(s, e)
        out.push(...this.close(1))
        continue
      }

      this.part = ""
      this.hear(s, e)
    }

    return out
  }

  /** What is left once the voice is done. */
  end(): WordTime[] {
    return this.open ? this.close(this.words.length - this.at) : []
  }

  private hear(s: number, e: number): void {
    const from = Math.max(this.last, s)
    this.open = {
      s: this.open?.s ?? from,
      e: Math.max(this.open?.e ?? from, from, e),
    }
  }

  /** Gives the next `count` written words the time heard since the last. */
  private close(count: number): WordTime[] {
    const { s, e } = this.open ?? { s: this.last, e: this.last }
    const each = count > 0 ? (e - s) / count : 0
    const out = this.words
      .slice(this.at, this.at + count)
      .map(({ w }, index) => ({
        w,
        s: Math.round(s + each * index),
        e: Math.round(s + each * (index + 1)),
      }))
    this.at += count
    this.open = null
    this.part = ""
    this.last = e
    return out
  }
}
