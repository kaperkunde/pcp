import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

// The rules for whoever works on the code: CLAUDE.md is read into every
// session, so it holds what applies everywhere and a map to the rest.

const root = path.resolve(import.meta.dirname, "..")
const read = (file: string) => readFileSync(path.join(root, file), "utf8")

/** Tracked files and new ones, never an ignored folder's. */
const ruleFiles = execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "*/CLAUDE.md",
    "docs/rules/*.md",
  ],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter((file) => file && existsSync(path.join(root, file)))

/** The files and headings a Markdown file links to, from the root. */
function links(file: string) {
  return [
    ...read(file).matchAll(/\]\((?!https?:)([^)#\s]+)(?:#([^)\s]+))?\)/g),
  ].map(([, target, anchor]) => ({
    target: path.posix.join(path.posix.dirname(file), target),
    anchor,
  }))
}

/** The anchors GitHub gives a file's headings. */
function anchors(file: string) {
  return [...read(file).matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
    heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-"),
  )
}

describe("CLAUDE.md", () => {
  it("stays short enough to be in every session", () => {
    // Over this, move a part's rules to its own file (Rules by area).
    expect(Buffer.byteLength(read("CLAUDE.md"))).toBeLessThan(32_000)
  })

  it("names every file of rules, so none is missed", () => {
    expect(ruleFiles.length).toBeGreaterThan(0)
    const linked = links("CLAUDE.md").map((link) => link.target)
    expect(ruleFiles.filter((file) => !linked.includes(file))).toEqual([])
  })

  it("links only to files and headings that exist, as do the others", () => {
    const broken = ["CLAUDE.md", ...ruleFiles].flatMap((file) =>
      links(file)
        .filter(
          ({ target, anchor }) =>
            !existsSync(path.join(root, target)) ||
            (anchor !== undefined && !anchors(target).includes(anchor)),
        )
        .map(({ target, anchor }) => `${file}: ${target}#${anchor ?? ""}`),
    )
    expect(broken).toEqual([])
  })
})
