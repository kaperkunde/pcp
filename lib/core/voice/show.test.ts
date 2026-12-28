import { describe, expect, it } from "vitest"

import { MAX_SHOW_LINKS } from "./limits"
import { shownContent, spokenLine } from "./show"

describe("spokenLine", () => {
  it("leaves a line without links, and its tags, as it is", () => {
    const line = "[warm] It is 12 (noon), see list[0]."
    expect(spokenLine(line)).toEqual({ text: line, links: [] })
  })

  it("speaks a label that is also a tag's name, or has brackets", () => {
    expect(spokenLine("Read [sighs](https://a.example/) now.").text).toBe(
      "Read sighs now.",
    )
    expect(spokenLine("Read [[v2] notes](https://a.example/).").text).toBe(
      "Read v2 notes.",
    )
  })

  it("names a link with no label by its site on the button only", () => {
    expect(spokenLine("Here: [**](<https://a.example/x>)")).toEqual({
      text: "Here:",
      links: [
        { label: "a.example", url: "https://a.example/x", site: "a.example" },
      ],
    })
  })
})

describe("shownContent", () => {
  const link = (address: string) => shownContent(`[github.com](${address})`)

  it("says which site a link opens, whatever its label", () => {
    expect(link("https://evil.example:8443/a")!.links[0]!.site).toBe(
      "evil.example:8443",
    )
    // A Cyrillic letter in a familiar name.
    expect(link("https://g\u0456thub.com/")!.links[0]!.site).toMatch(/^xn--/)
    expect(link("https://github.com\\@evil.example/")!.links[0]!.site).toBe(
      "github.com",
    )
  })

  it.each([
    "http://a.example",
    "file:///etc/passwd",
    "gg.pcp.voice:/oauth/callback",
    "https://github.com@evil.example/",
    `https://a.example/${"x".repeat(2_000)}`,
  ])("refuses %s", (address) => {
    expect(() => link(address)).toThrow()
  })

  it("leaves no link in the text, however markdown writes it", () => {
    const { text, links } = shownContent(
      [
        "Open [the page](https://a.example/ 'Title') first.",
        "![logo](//evil.example/x.png) [github.com]\u200b(//evil.example)",
        "[github.com][1]",
        "[1]: https://evil.example",
      ].join("\n"),
    )!

    expect(links.map((each) => each.label)).toEqual(["the page"])
    expect(text).toContain("Open the page first.\n")
    expect(text).not.toMatch(/\][(:]/)
  })

  it("is only buttons where there are only links, each once", () => {
    const { text, links } = shownContent(
      "- [One](https://a.example/1)\n- [Two](https://a.example/2)",
      spokenLine("[One](https://a.example/1)").links,
    )!

    expect(text).toBeNull()
    expect(links).toHaveLength(2)
  })

  it("is nothing for nothing, and bounded", () => {
    expect(shownContent(" \n\u200b ")).toBeNull()
    expect(() =>
      shownContent(
        Array.from(
          { length: MAX_SHOW_LINKS + 1 },
          (_, i) => `[${i}](https://a.example/${i})`,
        ).join(" "),
      ),
    ).toThrow()
  })
})
