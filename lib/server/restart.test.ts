import { afterEach, describe, expect, it, vi } from "vitest"

import { installerRestart, SHUTDOWN_GRACE_MS } from "./restart"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const INSTALLER = { PCP_CONTAINER: "1", PCP_INSTALLER: "1" }

describe("restarting PCP", () => {
  it.each([
    ["a checkout, dev or e2e", {}],
    ["an image the installer does not run", { PCP_CONTAINER: "1" }],
    ["the installer's variable outside a container", { PCP_INSTALLER: "1" }],
    ["the desktop app", { ...INSTALLER, PCP_DESKTOP: "1" }],
  ])("is not done in %s", (_name, env) => {
    expect(installerRestart(env)).toBeNull()
  })

  it("asks for the shutdown a stop runs, and ends the process if that hangs", () => {
    vi.useFakeTimers()
    const kill = vi.spyOn(process, "kill").mockReturnValue(true)
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never)

    installerRestart(INSTALLER)!()

    expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM")
    expect(exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(SHUTDOWN_GRACE_MS)
    expect(exit).toHaveBeenCalledWith(1)
  })
})
