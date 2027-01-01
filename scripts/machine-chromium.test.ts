import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { nameMachineChromium } from "./machine-chromium"

let dir: string
let machines: string
let wanted: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pcp-chromium-"))
  machines = path.join(dir, "chromium")
  wanted = path.join(dir, "wanted")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** What PLAYWRIGHT_CHROMIUM_EXECUTABLE is once the configs have asked. */
function named(vars: Record<string, string>) {
  const env = { ...vars } as unknown as NodeJS.ProcessEnv
  nameMachineChromium({ executablePath: () => wanted }, env)
  return env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
}

describe("the machine's own Chromium", () => {
  it("is named where the build Playwright wants is missing", () => {
    writeFileSync(machines, "")

    expect(named({ PLAYWRIGHT_BROWSERS_PATH: dir })).toBe(machines)
  })

  it("is left alone where that build is installed", () => {
    writeFileSync(machines, "")
    writeFileSync(wanted, "")

    expect(named({ PLAYWRIGHT_BROWSERS_PATH: dir })).toBeUndefined()
  })

  it("never replaces one that was named", () => {
    writeFileSync(machines, "")

    expect(
      named({
        PLAYWRIGHT_BROWSERS_PATH: dir,
        PLAYWRIGHT_CHROMIUM_EXECUTABLE: "/mine",
      }),
    ).toBe("/mine")
  })

  it("is not named where the variable is set to nothing", () => {
    writeFileSync(machines, "")

    expect(
      named({
        PLAYWRIGHT_BROWSERS_PATH: dir,
        PLAYWRIGHT_CHROMIUM_EXECUTABLE: "",
      }),
    ).toBe("")
  })

  it("is not named where the machine has none", () => {
    expect(named({ PLAYWRIGHT_BROWSERS_PATH: dir })).toBeUndefined()
    expect(named({})).toBeUndefined()
  })
})
