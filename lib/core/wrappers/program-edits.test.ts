import { describe, expect, it } from "vitest"

import { applyProgramEdits } from "./program-edits"

// update_wrapper's program_edits (#215): exact-match replacements, each old
// found exactly once in the program as it stands, applied in order, so a
// small fix to a big program costs a few hundred characters.

const PROGRAM = [
  'const page = await pcp.call("browser", "evaluate", { tab, script })',
  "const data = JSON.parse(page.split('Result (JSON):')[1])",
  "return data.items",
].join("\n")

describe("a wrapper tool's program edits", () => {
  it("applies each edit in order, the next one on what the last made", () => {
    expect(
      applyProgramEdits("lookup", PROGRAM, [
        {
          old: "JSON.parse(page.split('Result (JSON):')[1])",
          new: "page.result",
        },
        {
          old: "const data = page.result",
          new: "const { result: data } = page",
        },
      ]),
    ).toBe(
      [
        'const page = await pcp.call("browser", "evaluate", { tab, script })',
        "const { result: data } = page",
        "return data.items",
      ].join("\n"),
    )
  })

  it("takes the new text as it is, $ signs and all", () => {
    expect(
      applyProgramEdits("lookup", "return a", [
        { old: "return a", new: "return `$&${'$1'}`" },
      ]),
    ).toBe("return `$&${'$1'}`")
  })

  it("reads Windows line ends as the program's own", () => {
    expect(
      applyProgramEdits("lookup", "const a = 1\nreturn a", [
        { old: "const a = 1\r\nreturn a", new: "return 2\r\n" },
      ]),
    ).toBe("return 2\n")
  })

  it("refuses an old text that is not there, naming the edit", () => {
    expect(() =>
      applyProgramEdits("lookup", PROGRAM, [
        { old: "return data.items", new: "return data" },
        { old: "return data.items", new: "return []" },
      ]),
    ).toThrow(
      /lookup's program_edits\[1\] \(the 2nd\): its old text is not in the program as the edits before it left it/,
    )
  })

  it("refuses an old text that is there more than once, saying how often", () => {
    expect(() =>
      applyProgramEdits("lookup", PROGRAM, [{ old: "const", new: "let" }]),
    ).toThrow(
      /lookup's program_edits\[0\] \(the 1st\): its old text is in the program 2 times/,
    )
  })

  it("refuses an empty old text", () => {
    expect(() =>
      applyProgramEdits("lookup", PROGRAM, [{ old: "", new: "x" }]),
    ).toThrow(/program_edits\[0\] \(the 1st\): its old text is empty/)
  })
})
