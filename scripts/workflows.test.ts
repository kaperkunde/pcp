import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const root = path.resolve(__dirname, "..")
const read = (file: string) => readFileSync(path.join(root, file), "utf8")

// An update of pnpm changes package.json and desktop/package.json only. A
// workflow that named its own version kept the old one, which could not start
// the new one on macOS.
describe("the workflows' pnpm", () => {
  it.each(readdirSync(path.join(root, ".github/workflows")))(
    "is not a version of its own in %s",
    (file) => {
      expect(read(`.github/workflows/${file}`)).not.toMatch(/pnpm@/)
    },
  )

  it("is the same version for the app and the desktop wrapper", () => {
    const version = (file: string) =>
      (JSON.parse(read(file)) as { packageManager: string }).packageManager

    expect(version("package.json")).toMatch(/^pnpm@\d+\.\d+\.\d+/)
    expect(version("desktop/package.json")).toBe(version("package.json"))
  })
})
