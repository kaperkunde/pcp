import { describe, expect, it } from "vitest"

import { plainWords, sayable, sentences, withoutThinking } from "./chat-text"

/** As a stream would bring it: cut into pieces of every size. */
function think(text: string, size: number) {
  const thinking = withoutThinking()
  let out = ""
  for (let at = 0; at < text.length; at += size) {
    const { text: piece, restart } = thinking.push(text.slice(at, at + size))
    out = (restart ? "" : out) + piece
  }
  return out + thinking.end()
}

function pieces(text: string, size = text.length) {
  const cut = sentences()
  const all = []
  for (let at = 0; at < text.length; at += size) {
    all.push(...cut.push(text.slice(at, at + size)))
  }
  return [...all, ...cut.end()].map(({ kind, text: words }) =>
    kind === "code" ? { code: words } : words.trim(),
  )
}

describe("withoutThinking", () => {
  it.each([1, 2, 3, 7, 200])(
    "leaves reasoning out, in pieces of %i",
    (size) => {
      expect(think("<think>Is 3 < 4?\nYes.</think>It is 3 < 4.", size)).toBe(
        "It is 3 < 4.",
      )
      expect(think("One. <THINKING>x</THINKING>Two <b>.", size)).toBe(
        "One. Two <b>.",
      )
      // A model whose template wrote the first tag itself.
      expect(think("Let me see.</think>Four.", size)).toBe("Four.")
      // It never stopped thinking.
      expect(think("<think>Let me see", size)).toBe("")
      expect(think("a <", size)).toBe("a <")
    },
  )
})

describe("sentences", () => {
  it.each([1, 5, 500])("cuts at whole sentences, in pieces of %i", (size) => {
    expect(
      pieces(
        "It costs 3.50 today. See Dr. Smith, e.g. tomorrow! [Read. This](https://a.example/b. c) now.\n1. First\n2. Second",
        size,
      ),
    ).toEqual([
      "It costs 3.50 today.",
      "See Dr. Smith, e.g. tomorrow!",
      "[Read. This](https://a.example/b. c) now.",
      "1. First",
      "2. Second",
    ])
  })

  it.each([1, 4, 500])("keeps code apart, in pieces of %i", (size) => {
    expect(pieces("Run this:\n```sh\nls. a\n\n```\nDone.", size)).toEqual([
      "Run this:",
      { code: "ls. a" },
      "Done.",
    ])
  })

  it("cuts a line that does not end, at a pause", () => {
    const [first] = pieces(`${"word ".repeat(80)}, ${"more ".repeat(80)}`)
    expect((first as string).length).toBeLessThanOrEqual(600)
  })
})

describe("plainWords", () => {
  const words = (raw: string) => plainWords(raw).text

  it("says no markdown", () => {
    expect(words("## **Hello** _there_\n")).toBe("Hello there.")
    expect(words("- a `snake_case` name\n")).toBe("a snake_case name.")
    expect(words("| Name | Age |\n")).toBe("Name, Age.")
    expect(words("|---|:-:|\n")).toBe("")
    expect(words("---\n")).toBe("")
    expect(words("Great 🎉👍🏽!")).toBe("Great!")
    expect(words("It is **2*3** or 2 * 3<br>or ~~so~~")).toBe(
      "It is 2*3 or 2 * 3 or so",
    )
  })

  it("acts on no tag of a voice's", () => {
    expect(words("[voice:x model:y]Hi [laughs] there [1].")).toBe("Hi there.")
  })

  it("gives links apart, and only ones a phone may open", () => {
    expect(
      plainWords(
        "See [the **form**](https://shop.example.com/r), [this](javascript:alert(1)) or https://www.example.org/a.",
      ),
    ).toEqual({
      text: "See the form, this or example.org.",
      links: [
        {
          label: "the form",
          url: "https://shop.example.com/r",
          site: "shop.example.com",
        },
        {
          label: "www.example.org",
          url: "https://www.example.org/a",
          site: "www.example.org",
        },
      ],
    })
  })
})

it("sayable cuts at spaces", () => {
  expect(sayable("one two three", 8)).toEqual(["one two", "three"])
  expect(sayable("", 8)).toEqual([])
})
