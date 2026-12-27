import { describe, expect, it } from "vitest"

import { WordAligner } from "./word-times"

/** Spoken words of 100 ms each, in lines as a voice sends them. */
function times(text: string, ...lines: string[][]) {
  const aligner = new WordAligner(text)
  let at = 0
  const out = lines.map((words) =>
    aligner.add(words.map((word) => ({ word, s: at, e: (at += 100) }))),
  )
  return [...out, aligner.end()]
}

describe("word times on the words as written", () => {
  it("are the voice's own where the words are the same, punctuation aside", () => {
    expect(
      times("Hello, world. Bye!", ["Hello", ",", "world", "."], ["Bye"]),
    ).toEqual([
      [
        { w: "Hello,", s: 0, e: 100 },
        { w: "world.", s: 200, e: 300 },
      ],
      [{ w: "Bye!", s: 400, e: 500 }],
      [],
    ])
  })

  it("put a word spoken in parts together, over lines too", () => {
    expect(times("I don't know", ["I", "do"], ["n't", "know"])).toEqual([
      [{ w: "I", s: 0, e: 100 }],
      [
        { w: "don't", s: 100, e: 300 },
        { w: "know", s: 300, e: 400 },
      ],
      [],
    ])
  })

  it("give a number its spoken words' time", () => {
    expect(
      times(
        "It costs $25 now",
        ["It", "costs", "twenty", "five"],
        ["dollars", "now"],
      ).flat(),
    ).toEqual([
      { w: "It", s: 0, e: 100 },
      { w: "costs", s: 100, e: 200 },
      { w: "$25", s: 200, e: 500 },
      { w: "now", s: 500, e: 600 },
    ])
  })

  it("share the time at the end, and never go back in time", () => {
    expect(times("About 5 km", ["About", "five", "kilometers"]).at(-1)).toEqual(
      [
        { w: "5", s: 100, e: 200 },
        { w: "km", s: 200, e: 300 },
      ],
    )
    const aligner = new WordAligner("a b")
    expect(
      aligner.add([
        { word: "a", s: 500, e: 900 },
        { word: "b", s: 100, e: 200 },
      ]),
    ).toEqual([
      { w: "a", s: 500, e: 900 },
      { w: "b", s: 900, e: 900 },
    ])
  })

  it("say nothing for a voice that says nothing", () => {
    expect(times("Hello there", []).flat()).toEqual([])
  })
})
