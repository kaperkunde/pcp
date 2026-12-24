import { existsSync, readFileSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { scratchDatabase } from "../test-db"
import { PCP_VERSION } from "../version"
import { setupVault } from "../vault"
import { installSignalFile } from "./host-signal"
import {
  checkNow,
  reconcileUpdates,
  setUpdateChannel,
  setUpdateFetch,
  updateTimerActive,
  updatesIdle,
  updateTick,
} from "./runtime"
import {
  availableUpdate,
  clearFinishedInstall,
  defaultChannel,
  INSTALL_REQUEST_FRESH_MS,
  lastInstallState,
  pendingInstallRequest,
  requestInstall,
  getUpdateConfig,
  getUpdateStatus,
  saveUpdateConfig,
  saveUpdateStatus,
  updatesOverview,
} from "./state"

// The background side as the Server Actions drive it: a timer while the
// check is on, none while it is off, and "Check now" either way.

let cleanup: () => Promise<void>
let asked = 0

function answer(tag: string): typeof fetch {
  return (async () => {
    asked++
    return new Response(
      JSON.stringify({ tag_name: tag, body: "notes", assets: [] }),
      { status: 200 },
    )
  }) as typeof fetch
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  asked = 0
})

afterEach(async () => {
  await saveUpdateConfig({ check: false })
  await reconcileUpdates()
  await updatesIdle()
  setUpdateFetch()
  await cleanup()
})

describe("the update check's settings", () => {
  it("is on until the owner turns it off", async () => {
    expect(await getUpdateConfig()).toEqual({
      check: true,
      channel: "stable",
    })

    await saveUpdateConfig({ check: false })
    expect((await getUpdateConfig()).check).toBe(false)

    await saveUpdateConfig({ check: true })
    expect((await getUpdateConfig()).check).toBe(true)
  })

  it("keeps the channel when the check changes, and the check when the channel does", async () => {
    await saveUpdateConfig({ check: false })
    await setUpdateChannel("develop")
    expect(await getUpdateConfig()).toEqual({
      check: false,
      channel: "develop",
    })

    await saveUpdateConfig({ check: true })
    expect((await getUpdateConfig()).channel).toBe("develop")
  })

  it("follows the channel this PCP came from until the owner picks one", () => {
    expect(defaultChannel("0.4.2")).toBe("stable")
    expect(defaultChannel("0.4.3-dev.12")).toBe("develop")
  })
})

describe("the develop channel", () => {
  const NOW = new Date("2026-10-05T12:00:00Z")

  /** GitHub's list of releases, newest first, as the develop channel reads it. */
  function list(...tags: string[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      asked++
      expect(input.toString()).toBe(
        "https://api.github.com/repos/kaperkunde/pcp/releases?per_page=10",
      )
      return new Response(
        JSON.stringify(
          tags.map((tag) => ({ tag_name: tag, body: "", assets: [] })),
        ),
        { status: 200 },
      )
    }) as typeof fetch
  }

  it("asks for the newest releases and offers the latest build", async () => {
    await setUpdateChannel("develop")
    setUpdateFetch(list("v999.0.1-dev.4", "v999.0.0", "v999.0.1-dev.3"))

    const status = await checkNow()

    expect(status.latest?.version).toBe("999.0.1-dev.4")
    expect(await updatesOverview()).toMatchObject({
      channel: "develop",
      available: true,
      downloads:
        "https://github.com/kaperkunde/pcp/releases/download/v999.0.1-dev.4",
    })
  })

  it("offers the desktop app only a version that has its file", async () => {
    const releases = [
      { tag_name: "v999.0.1-dev.4", assets: [] },
      { tag_name: "v999.0.0", assets: [{ name: "PCP-mac-arm64.dmg" }] },
    ]
    setUpdateFetch(
      (async () =>
        new Response(JSON.stringify(releases))) as unknown as typeof fetch,
    )
    await setUpdateChannel("develop")

    vi.stubEnv("PCP_DESKTOP", "1")
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
    vi.spyOn(process, "arch", "get").mockReturnValue("arm64")
    try {
      expect((await checkNow()).latest?.version).toBe("999.0.0")
      expect((await updatesOverview()).downloads).toBe(
        "https://github.com/kaperkunde/pcp/releases/latest/download",
      )
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    }

    expect((await checkNow()).latest?.version).toBe("999.0.1-dev.4")
  })

  it("forgets what the other channel found, and keeps an install the owner asked for", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()
    const request = await requestInstall(NOW)

    await setUpdateChannel("develop")
    expect(await getUpdateStatus()).toEqual({
      installRequest: request,
      lastInstall: {
        id: request.id,
        at: request.at,
        from: PCP_VERSION,
        to: "999.0.0",
      },
    })
    expect(await availableUpdate()).toBeNull()

    // Picking the channel it already follows changes nothing.
    setUpdateFetch(list("v999.0.1-dev.1"))
    await checkNow()
    await setUpdateChannel("develop")
    expect((await getUpdateStatus()).latest?.version).toBe("999.0.1-dev.1")
  })

  it("is written into the installer's request for an installer that reads it", async () => {
    await setUpdateChannel("develop")
    setUpdateFetch(list("v999.0.1-dev.4"))
    await checkNow()

    const request = await requestInstall(NOW, {
      signalHost: true,
      signalChannel: "develop",
    })
    expect(readFileSync(installSignalFile(), "utf8")).toBe(
      `${request.id} ${NOW.getTime() / 1000} develop\n`,
    )
    expect(request.version).toBe("999.0.1-dev.4")
  })
})

describe("the update runtime", () => {
  it("runs a timer while the check is on and none once it is off", async () => {
    await reconcileUpdates()
    expect(updateTimerActive()).toBe(true)

    await saveUpdateConfig({ check: false })
    await reconcileUpdates()
    expect(updateTimerActive()).toBe(false)
    expect(asked).toBe(0)
  })

  it("asks nothing on its own while the check is off", async () => {
    setUpdateFetch(answer("v9.9.9"))
    await saveUpdateConfig({ check: false })
    await reconcileUpdates()
    await updatesIdle()

    expect(updateTimerActive()).toBe(false)
    expect(asked).toBe(0)
  })

  it("checks when the owner asks, with the timer off, and keeps the result", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await saveUpdateConfig({ check: false })

    const status = await checkNow()

    expect(asked).toBe(1)
    expect(status.latest?.version).toBe("999.0.0")
    expect(await availableUpdate()).toEqual({
      version: "999.0.0",
      url: "https://github.com/kaperkunde/pcp/releases/tag/v999.0.0",
    })
    expect(await updatesOverview()).toMatchObject({
      check: false,
      available: true,
      error: null,
      latest: { version: "999.0.0", notes: "notes" },
    })
  })

  it("shows no update when the latest release is this one", async () => {
    setUpdateFetch(answer("v0.0.1"))
    await checkNow()

    expect(await availableUpdate()).toBeNull()
    expect((await updatesOverview()).available).toBe(false)
  })

  it("keeps an install request the owner made while a round was out", async () => {
    await saveUpdateStatus({
      installRequest: {
        id: "r1",
        at: "2026-10-05T10:00:00.000Z",
        version: "9.9.9",
      },
    })
    setUpdateFetch(answer("v9.9.9"))

    await checkNow()

    expect((await getUpdateStatus()).installRequest).toMatchObject({ id: "r1" })
  })

  it("reports a failure and keeps what it knew", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()
    setUpdateFetch((async () => {
      throw new TypeError("fetch failed")
    }) as typeof fetch)

    const status = await checkNow()

    expect(status.lastError).toMatch(/could not reach GitHub/)
    expect(status.latest?.version).toBe("999.0.0")
    expect(status.nextAttemptAt).toBeTruthy()
  })

  it("asks nothing before PCP is set up, and does once it is", async () => {
    setUpdateFetch(answer("v9.9.9"))
    await saveUpdateConfig({ check: true })
    await updateTick()
    expect(asked).toBe(0)

    await setupVault({ name: "Ada", password: "correct horse battery" })
    await updateTick()
    expect(asked).toBe(1)
  })
})

describe("an install request for the desktop app", () => {
  const NOW = new Date("2026-10-05T12:00:00Z")
  const later = (ms: number) => new Date(NOW.getTime() + ms)

  it("needs a newer release to install", async () => {
    await expect(requestInstall(NOW)).rejects.toThrow(/no newer version/)

    setUpdateFetch(answer("v0.0.1"))
    await checkNow()
    await expect(requestInstall(NOW)).rejects.toThrow(/no newer version/)
  })

  it("is offered to the app while it is fresh, then let go", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()

    const request = await requestInstall(NOW)

    expect(request.version).toBe("999.0.0")
    expect(await pendingInstallRequest(later(60_000))).toEqual(request)
    expect(
      await pendingInstallRequest(later(INSTALL_REQUEST_FRESH_MS + 1)),
    ).toBeNull()
  })

  it("is cleared at boot once it is too old or this version answers it", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()
    await requestInstall(NOW)

    await clearFinishedInstall(later(60_000))
    expect((await getUpdateStatus()).installRequest).toBeTruthy()

    await clearFinishedInstall(later(INSTALL_REQUEST_FRESH_MS + 1))
    expect((await getUpdateStatus()).installRequest).toBeUndefined()
    // What the check found stays.
    expect((await getUpdateStatus()).latest?.version).toBe("999.0.0")

    await saveUpdateStatus({
      installRequest: { id: "old", at: NOW.toISOString(), version: "0.0.1" },
    })
    await clearFinishedInstall(later(60_000))
    expect((await getUpdateStatus()).installRequest).toBeUndefined()
  })

  it("is remembered as the last install past the restart, finished once its version runs", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()
    const request = await requestInstall(NOW)
    const last = {
      id: request.id,
      at: request.at,
      from: PCP_VERSION,
      to: "999.0.0",
    }

    expect((await getUpdateStatus()).lastInstall).toEqual(last)
    expect(lastInstallState(await getUpdateStatus(), later(60_000))).toEqual({
      ...last,
      state: "installing",
    })

    // The restart: the request is let go of, the record stays.
    await clearFinishedInstall(later(INSTALL_REQUEST_FRESH_MS + 1))
    const status = await getUpdateStatus()
    expect(status.installRequest).toBeUndefined()
    expect(status.lastInstall).toEqual(last)

    // Still this version once the request is old: it did not finish.
    expect(
      lastInstallState(status, later(INSTALL_REQUEST_FRESH_MS + 1))?.state,
    ).toBe("not_finished")
    // The version it asked for runs: finished, whenever it is read.
    expect(
      lastInstallState(status, later(24 * 60 * 60_000), "999.0.0")?.state,
    ).toBe("finished")
    // Or a later one (the newest at the yes, the daily update, a hand
    // update): it got there, and further.
    expect(
      lastInstallState(status, later(24 * 60 * 60_000), "999.0.3")?.state,
    ).toBe("finished")
    expect(lastInstallState({}, NOW)).toBeNull()
  })

  it("installs only the version the owner was shown, while it is the newest", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()

    await expect(requestInstall(NOW, { version: "998.0.0" })).rejects.toThrow(
      /v998\.0\.0 is no longer the newest version PCP knows of \(v999\.0\.0 is\)/,
    )
    expect((await getUpdateStatus()).installRequest).toBeUndefined()
    expect((await getUpdateStatus()).lastInstall).toBeUndefined()

    const request = await requestInstall(NOW, { version: "999.0.0" })
    expect(request.version).toBe("999.0.0")
  })

  it("is left in the data folder for the installer only when asked", async () => {
    setUpdateFetch(answer("v999.0.0"))
    await checkNow()

    await requestInstall(NOW)
    expect(existsSync(installSignalFile())).toBe(false)

    const request = await requestInstall(NOW, { signalHost: true })
    // One line a POSIX shell can check: the id, then seconds since 1970.
    expect(readFileSync(installSignalFile(), "utf8")).toBe(
      `${request.id} ${NOW.getTime() / 1000}\n`,
    )

    await clearFinishedInstall(later(60_000))
    expect(existsSync(installSignalFile())).toBe(true)

    await clearFinishedInstall(later(INSTALL_REQUEST_FRESH_MS + 1))
    expect(existsSync(installSignalFile())).toBe(false)
    // Nothing to remove is fine too.
    await clearFinishedInstall(later(INSTALL_REQUEST_FRESH_MS + 1))
  })
})
