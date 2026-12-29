import { randomBytes } from "node:crypto"

import { describe, expect, it, vi } from "vitest"

import {
  estimatedBits,
  looksLikeCredential,
  maskedValue,
  readsAsWords,
  valueMasker,
} from "./value-masks"

// The masker the browser's typed secrets and pass-only kept values share:
// what stands in for a value found in JSON text leaves it valid JSON.

function masker(value: string) {
  return valueMasker([maskedValue("id1", value)], {
    render: (label) => `[kept: ${label}]`,
    minNormalChars: 8,
  })!
}

describe("a value found right after a JSON escape", () => {
  it("takes the escape's backslash with it", () => {
    // \n, then the value: normalised, the backslash is a separator, so the
    // run would start at the n.
    const text = JSON.stringify({ a: "x\ntok8f3KdPq2ZxW91" })
    expect(text).toContain("\\ntok")

    const masked = masker("ntok8f3KdPq2ZxW91")(text)

    expect(masked).not.toContain("\\[kept")
    expect(JSON.parse(masked)).toEqual({ a: "x[kept: id1]" })
  })

  it("takes a \\u escape it starts inside of, at either end", () => {
    const start = '{"a":"\\u00e9abcdefgh1234"}'
    const atStart = masker("00e9abcdefgh1234")(start)
    expect(JSON.parse(atStart)).toEqual({ a: "[kept: id1]" })

    const end = '{"a":"abcdefgh1234\\u00e9 and more"}'
    const atEnd = masker("abcdefgh1234u0")(end)
    expect(JSON.parse(atEnd)).toEqual({ a: "[kept: id1] and more" })
  })

  it("leaves a whole escape before the value alone, and an escaped backslash", () => {
    const text = JSON.stringify({ a: "line\n tok8f3KdPq2ZxW91", b: "c:\\\\" })
    const masked = masker("tok8f3KdPq2ZxW91")(text)

    expect(JSON.parse(masked)).toEqual({
      a: "line\n [kept: id1]",
      b: "c:\\\\",
    })

    const after = '{"a":"\\\\tok8f3KdPq2ZxW91"}'
    expect(JSON.parse(masker("tok8f3KdPq2ZxW91")(after))).toEqual({
      a: "\\[kept: id1]",
    })
  })
})

describe("the pass over a text, with as many values as a token can hold", () => {
  // 300 results, each in two forms: 600 values of 600 lengths up to 16K.
  const lengths = Array.from(
    { length: 600 },
    (_, index) => 8 + Math.floor((index * 16_376) / 599),
  )
  const options = {
    render: (label: string) => `[kept: ${label}]`,
    minNormalChars: 8,
    repeating: "words" as const,
  }

  function timed(values: ReturnType<typeof maskedValue>[], text: string) {
    const masker = valueMasker(values, options)!
    const started = performance.now()
    const masked = masker(text)
    return { masked, ms: performance.now() - started }
  }

  it("stays one pass when the values share a stretch the text repeats", () => {
    const values = lengths.map((length, index) =>
      maskedValue(
        `r${index}`,
        `QWERTY${randomBytes(length)
          .toString("hex")
          .slice(0, length - 6)}`,
      ),
    )
    // Was about 2 s for this before the values were anchored.
    expect(timed(values, "QWERTY".repeat(16_667)).ms).toBeLessThan(1_000)
  })

  it("leaves a value that repeats itself to whole words, so a text of it costs a pass", () => {
    const values = lengths.map((length, index) =>
      maskedValue(`r${index}`, "A".repeat(length)),
    )
    // Did not finish in two minutes before.
    const { masked, ms } = timed(values, "A".repeat(100_000))
    expect(ms).toBeLessThan(1_000)
    expect(masked).toBe("A".repeat(100_000))

    // As a whole word it is still found.
    expect(valueMasker(values, options)!(`x ${"A".repeat(8)} y`)).toBe(
      "x [kept: r0] y",
    )
  })

  it("still finds a value that does not repeat itself inside a longer word", () => {
    const value = "tok8f3KdPq2ZxW91mLr"
    const masker = valueMasker([maskedValue("r1", value)], options)!
    expect(masker(`prefix${value.toLowerCase()}suffix`)).toBe(
      "prefix[kept: r1]suffix",
    )
  })
})

describe("which values are worth masking (#206)", () => {
  it("leaves common words, short phrases, names and host names alone", () => {
    for (const value of [
      "development",
      "Development",
      "production",
      "PRODUCTION",
      "Amsterdam",
      "true",
      "software development",
      "from decision to production",
      "kaperkunde",
      "kaperkunde.com",
      "it's-a-setting",
      "Ångström",
    ]) {
      expect(looksLikeCredential(value), value).toBe(false)
    }
  })

  it("leaves short numbers and dates alone", () => {
    for (const value of ["12345678", "2026-12-03", "31 12 2026", "0612345"]) {
      expect(looksLikeCredential(value), value).toBe(false)
    }
  })

  it("masks keys, tokens, passwords and other values with room to guess", () => {
    for (const value of [
      "Tr0ub4dor&3",
      "hunter22",
      "aB3$xY9!",
      "d41d8cd98f00b204e9800998ecf8427e",
      "sk-proj-4f9KdPq2ZxW91mLrT0aB3xY9",
      "tok_8f3KdPq2ZxW91mLr",
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "postgres://app:s3cret@db.example/main",
      "4111 1111 1111 1111 22",
    ]) {
      expect(looksLikeCredential(value), value).toBe(true)
    }
  })

  it("masks a long run of words, which reads more like a passage than a setting", () => {
    expect(
      looksLikeCredential("the quick brown fox jumps over the lazy dog"),
    ).toBe(true)
  })

  it("reads words as text writes them, not mixed case", () => {
    expect(readsAsWords("Development Architecture")).toBe(true)
    expect(readsAsWords("xKqPzLmWvBnRtYsD")).toBe(false)
    expect(looksLikeCredential("xKqPzLmWvBnRtYsD")).toBe(true)
  })

  it("estimates the guessing space by the kinds of character, separators out", () => {
    expect(estimatedBits("12345678")).toBeCloseTo(8 * Math.log2(10))
    expect(estimatedBits("2026-12-03")).toBeCloseTo(8 * Math.log2(10))
    expect(estimatedBits("aaaa")).toBeCloseTo(4 * Math.log2(26))
    expect(estimatedBits("")).toBe(0)
  })
})

describe("a value remembered by another bundle's copy of the module", () => {
  it("is found by this one, as a word and as a run", async () => {
    vi.resetModules()
    const first = await import("./value-masks")
    const values = [first.maskedValue("id1", "tok8f3KdPq2ZxW91")]
    vi.resetModules()
    const second = await import("./value-masks")
    const mask = second.valueMasker(values, {
      render: (label) => `[kept: ${label}]`,
      minNormalChars: 8,
    })!

    expect(second.valueMasker).not.toBe(first.valueMasker)
    expect(mask("the key tok8f3KdPq2ZxW91 works")).toBe(
      "the key [kept: id1] works",
    )
    expect(mask("the key TOK8-F3KD-PQ2Z-XW91 works")).toBe(
      "the key [kept: id1] works",
    )
  })
})
