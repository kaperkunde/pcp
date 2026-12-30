import { createHash } from "node:crypto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { exportVault, readExport, restoreExport } from "./backup"
import { createBrowserServer, findBrowserServer } from "./browser/server"
import { db } from "./db"
import {
  checkEditionConfig,
  EditionConfigError,
  HOSTED_CAPS,
  hostedEnv,
  hostSettingsManaged,
  parseHostedEnv,
  parseLimits,
} from "./edition"
import { getHostJson, getHostSetting, setHostJson } from "./host-settings"
import { DDNS_CONFIG_KEY, getDdnsConfig } from "./network/ddns"
import {
  getPcpggConfig,
  PCPGG_CONFIG_KEY,
  savePcpggConfig,
} from "./network/pcpgg"
import {
  edgePorts,
  networkIdle,
  networkOverview,
  reconcileNetwork,
} from "./network/runtime"
import { getTlsConfig, TLS_CONFIG_KEY } from "./network/tls"
import { RESOURCE_BOUNDS } from "./resources/limits"
import {
  checkResourceConfig,
  chooseResources,
  EMPTY_CONFIG,
  getResourceConfig,
  type Machine,
  RESOURCES_CONFIG_KEY,
  resourceBounds,
  resourcesOverview,
} from "./resources/state"
import { getSetting, SETTING_PUBLIC_URL, setSetting } from "./settings"
import {
  claimAllows,
  requireSetupClaim,
  SETUP_CLAIM_USED_KEY,
  setupClaimState,
  spendSetupClaim,
} from "./setup-claim"
import { scratchDatabase } from "./test-db"
import { UPDATE_CONFIG_KEY } from "./updates/state"
import { setupVault, unlockOwnerVault } from "./vault"
import { deleteVault } from "./vault-reset"

// A PCP pcp.gg hosts (PCP_EDITION=hosted, lib/core/edition.ts), behaviour by
// behaviour: who may set it up, how it reaches pcp.gg, which of the
// machine's settings are pcp.gg's, the operator's caps on the resource
// settings, and what a restore brings in. Each row runs hosted and, where
// it differs, self-hosted beside it.

const CLAIM = "claim-token-from-the-pcp-gg-dashboard"
const CLAIM_SHA256 = createHash("sha256").update(CLAIM).digest("hex")
const KEY = "pcpgg_hostedtenantkey0123456789"
const PASSWORD = "correct horse battery staple"
const EXPORT_PASSWORD = "a long export password"

const MACHINE: Machine = {
  memoryBytes: 16 * 1024 ** 3,
  processors: 8,
  disk: { freeBytes: 500 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
}

let cleanup: () => Promise<void>

function selfHosted() {
  for (const name of [
    "PCP_EDITION",
    "PCP_FEATURES",
    "PCP_LIMITS",
    "PCP_PCPGG_KEY",
    "PCP_PUBLIC_URL",
    "PCP_SETUP_CLAIM_SHA256",
  ]) {
    vi.stubEnv(name, "")
  }
}

function hosted(env: Record<string, string> = {}) {
  selfHosted()
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_SETUP_CLAIM_SHA256", CLAIM_SHA256)
  vi.stubEnv("PCP_PCPGG_KEY", KEY)
  vi.stubEnv("PCP_PUBLIC_URL", "https://ada.pcp.gg")
  // Nothing answers here: the connector keeps trying, and the tests stop it.
  vi.stubEnv("PCP_PCPGG_RELAY_URL", "ws://127.0.0.1:9/v1/connect")
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value)
  }
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  selfHosted()
})

afterEach(async () => {
  // Whatever a test started on the network stops with the settings.
  selfHosted()
  await setHostJson(PCPGG_CONFIG_KEY, null)
  await setHostJson(TLS_CONFIG_KEY, null)
  await setHostJson(DDNS_CONFIG_KEY, null)
  await reconcileNetwork()
  await networkIdle()
  vi.unstubAllEnvs()
  await cleanup()
})

describe("what pcp.gg hands a hosted PCP", () => {
  it("reads the key, the address and the claim, and only when hosted", () => {
    hosted()
    expect(hostedEnv()).toEqual({
      pcpggKey: KEY,
      publicUrl: "https://ada.pcp.gg",
      setupClaimSha256: CLAIM_SHA256,
    })
    expect(hostSettingsManaged()).toBe(true)

    selfHosted()
    vi.stubEnv("PCP_PCPGG_KEY", KEY)
    expect(hostedEnv()).toBeNull()
    expect(hostSettingsManaged()).toBe(false)
  })

  it("leaves the machine's settings to the owner where a plan turns them on", () => {
    hosted({ PCP_FEATURES: "hostSettings=on" })
    expect(hostSettingsManaged()).toBe(false)
  })

  it.each([
    ["a key that is not one", { PCP_PCPGG_KEY: "nope" }, /PCP_PCPGG_KEY/],
    [
      "an address over http",
      { PCP_PUBLIC_URL: "http://ada.pcp.gg" },
      /PCP_PUBLIC_URL/,
    ],
    [
      "an address with a path",
      { PCP_PUBLIC_URL: "https://ada.pcp.gg/x" },
      /PCP_PUBLIC_URL/,
    ],
    [
      "a claim that is not a SHA-256",
      { PCP_SETUP_CLAIM_SHA256: "abc" },
      /PCP_SETUP_CLAIM_SHA256/,
    ],
  ])("stops PCP at boot for %s", (_label, env, message) => {
    expect(() => parseHostedEnv(env)).toThrow(EditionConfigError)
    expect(() => parseHostedEnv(env)).toThrow(message)
    hosted(env)
    expect(() => checkEditionConfig()).toThrow(message)
  })

  it("takes a trailing slash and upper-case hex as they come", () => {
    expect(
      parseHostedEnv({
        PCP_PUBLIC_URL: "https://ada.pcp.gg/",
        PCP_SETUP_CLAIM_SHA256: CLAIM_SHA256.toUpperCase(),
      }),
    ).toEqual({
      pcpggKey: null,
      publicUrl: "https://ada.pcp.gg",
      setupClaimSha256: CLAIM_SHA256,
    })
  })

  it("refuses caps under which kept results could not hold the largest file", () => {
    expect(() =>
      parseLimits(JSON.stringify({ resources: { fileMb: 512, keptMb: 256 } })),
    ).toThrow(/keptMb/)
  })
})

describe("the setup claim", () => {
  it("is not asked for on a self-hosted PCP", async () => {
    expect(await setupClaimState(null)).toBe("open")
    await expect(requireSetupClaim(null)).resolves.toBeUndefined()
  })

  it.each([
    ["no token", null, "missing"],
    ["an empty token", "  ", "missing"],
    ["another token", "someone-else", "wrong"],
    ["a token far too long", "x".repeat(10_000), "wrong"],
    ["the token on the link", CLAIM, "valid"],
  ] as const)("reads %s as %s", async (_label, token, state) => {
    hosted()
    expect(await setupClaimState(token)).toBe(state)
    expect(claimAllows(await setupClaimState(token))).toBe(state === "valid")
  })

  it("lets nobody set up a hosted PCP pcp.gg gave no claim", async () => {
    hosted({ PCP_SETUP_CLAIM_SHA256: "" })
    expect(await setupClaimState(CLAIM)).toBe("unset")
    await expect(requireSetupClaim(CLAIM)).rejects.toThrow(/not ready/)
  })

  it("sets up one vault: the link is refused once used, also after Delete vault", async () => {
    hosted()
    await requireSetupClaim(CLAIM)
    const { vaultId, dek } = await setupVault({
      name: "Ada",
      password: PASSWORD,
    })
    await spendSetupClaim()
    // The hash alone is kept.
    expect(await getHostSetting(SETUP_CLAIM_USED_KEY)).toBe(CLAIM_SHA256)

    await deleteVault({ vaultId, dek })
    expect(await setupClaimState(CLAIM)).toBe("used")
    await expect(requireSetupClaim(CLAIM)).rejects.toThrow(/used already/)

    // pcp.gg's new link opens it again.
    const fresh = "a-fresh-claim-from-pcp-gg"
    vi.stubEnv(
      "PCP_SETUP_CLAIM_SHA256",
      createHash("sha256").update(fresh).digest("hex"),
    )
    expect(await setupClaimState(fresh)).toBe("valid")
  })
})

describe("the machine's settings on a hosted PCP", () => {
  it("connects to pcp.gg with pcp.gg's key, whatever a setting says", async () => {
    await setHostJson(PCPGG_CONFIG_KEY, {
      key: "pcpgg_ownerspastedkey0123456789",
      agreedAt: "2026-01-01T00:00:00.000Z",
    })
    expect((await getPcpggConfig())?.key).toBe(
      "pcpgg_ownerspastedkey0123456789",
    )

    hosted()
    expect((await getPcpggConfig())?.key).toBe(KEY)

    hosted({ PCP_PCPGG_KEY: "" })
    expect(await getPcpggConfig()).toBeNull()
  })

  it("runs no dynamic DNS and serves no HTTPS of an owner's own name", async () => {
    await setHostJson(DDNS_CONFIG_KEY, {
      provider: "duckdns",
      subdomain: "ada",
      token: "duck-token",
    })
    await setHostJson(TLS_CONFIG_KEY, {
      domain: "pcp.example.com",
      email: null,
      agreedAt: "2026-01-01T00:00:00.000Z",
    })
    expect(await getDdnsConfig()).not.toBeNull()
    expect(await getTlsConfig()).not.toBeNull()

    hosted({ PCP_PCPGG_KEY: "" })
    expect(await getDdnsConfig()).toBeNull()
    expect(await getTlsConfig()).toBeNull()

    await reconcileNetwork()
    await networkIdle()
    // No port 80 or 443 opened: nothing but the connector reaches PCP.
    expect(edgePorts()).toBeNull()
    expect(await networkOverview()).toMatchObject({
      ddns: null,
      https: null,
      pcpgg: null,
    })
  })

  it("keeps the certificate for the pcp.gg name", async () => {
    hosted()
    await setHostJson(TLS_CONFIG_KEY, {
      domain: "ada.pcp.gg",
      email: null,
      agreedAt: "2026-01-01T00:00:00.000Z",
      via: "pcpgg",
    })
    expect(await getTlsConfig()).toMatchObject({ domain: "ada.pcp.gg" })
  })

  it("starts the connector from the environment, with no setting saved", async () => {
    hosted()
    await reconcileNetwork()
    await networkIdle()

    const { pcpgg } = await networkOverview()
    expect(pcpgg).not.toBeNull()
    expect(await getHostJson(PCPGG_CONFIG_KEY)).toBeNull()
  })

  it("is changed by the owner on a self-hosted PCP", async () => {
    await savePcpggConfig({ key: KEY, agreed: true })
    expect((await getPcpggConfig())?.key).toBe(KEY)
  })
})

describe("the resource settings under pcp.gg's caps", () => {
  it("holds every setting's bound to the cap, and leaves self-hosted ones alone", () => {
    expect(resourceBounds()).toEqual(RESOURCE_BOUNDS)

    hosted()
    const bounds = resourceBounds()
    for (const [field, cap] of Object.entries(HOSTED_CAPS.resources)) {
      const name = field as keyof typeof RESOURCE_BOUNDS
      expect(bounds[name]).toEqual({ min: RESOURCE_BOUNDS[name].min, max: cap })
    }
  })

  it("caps PCP's own picks on a big machine", () => {
    const self = chooseResources(EMPTY_CONFIG, MACHINE)
    expect(self.storeMb).toBeGreaterThan(HOSTED_CAPS.resources.storeMb)

    hosted()
    const capped = chooseResources(EMPTY_CONFIG, MACHINE)
    for (const [field, cap] of Object.entries(HOSTED_CAPS.resources)) {
      expect(capped[field as keyof typeof capped]).toBeLessThanOrEqual(cap)
    }
    expect(capped.storeMb).toBe(HOSTED_CAPS.resources.storeMb)
  })

  it("lets the owner set less, never more", () => {
    hosted()
    expect(
      checkResourceConfig({ ...EMPTY_CONFIG, storeMb: 1024 }, MACHINE).storeMb,
    ).toBe(1024)
    expect(() =>
      checkResourceConfig({ ...EMPTY_CONFIG, storeMb: 6000 }, MACHINE),
    ).toThrow(/as pcp\.gg hosts it/)
    expect(() =>
      checkResourceConfig({ ...EMPTY_CONFIG, programsAtOnce: 3 }, MACHINE),
    ).toThrow(/Programs at once/)
  })

  it("takes a value saved above the cap as PCP's pick within it", async () => {
    await setHostJson(RESOURCES_CONFIG_KEY, { storeMb: 50_000, fileMb: 32 })
    expect((await getResourceConfig()).storeMb).toBe(50_000)

    hosted()
    expect(await getResourceConfig()).toMatchObject({
      storeMb: null,
      fileMb: 32,
    })
    const overview = await resourcesOverview()
    expect(overview.capped).toBe(true)
    expect(overview.chosen.storeMb).toBeLessThanOrEqual(
      HOSTED_CAPS.resources.storeMb,
    )
    expect(overview.bounds.storeMb.max).toBe(HOSTED_CAPS.resources.storeMb)
  })

  it("follows the operator's PCP_LIMITS", () => {
    hosted({ PCP_LIMITS: JSON.stringify({ resources: { storeMb: 10_240 } }) })
    expect(resourceBounds().storeMb.max).toBe(10_240)
  })
})

describe("restoring into a hosted PCP", { timeout: 60_000 }, () => {
  async function selfHostedExport() {
    const { vaultId, dek } = await setupVault({
      name: "Ada",
      password: PASSWORD,
    })
    const ctx = { vaultId, dek }
    await setSetting(ctx, SETTING_PUBLIC_URL, "https://pcp.home.example")
    await createBrowserServer(ctx)
    await setHostJson(DDNS_CONFIG_KEY, {
      provider: "duckdns",
      subdomain: "ada",
      token: "duck-token",
    })
    await setHostJson(UPDATE_CONFIG_KEY, { check: true })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    await deleteVault(ctx)
    await setHostJson(DDNS_CONFIG_KEY, null)
    await setHostJson(UPDATE_CONFIG_KEY, null)

    return file
  }

  it("never brings in the machine's settings or the pinned address, and keeps the rest whole", async () => {
    const file = await selfHostedExport()

    hosted()
    const { payload, preview } = await readExport(file, EXPORT_PASSWORD, {
      into: "fresh",
    })
    // Not offered: the box to restore them does not show.
    expect(preview.host).toBeNull()
    await restoreExport(
      payload,
      { into: "fresh" },
      { restoreHostSettings: true },
    )

    expect(await getHostJson(DDNS_CONFIG_KEY)).toBeNull()
    expect(await getHostJson(UPDATE_CONFIG_KEY)).toBeNull()
    const ctx = await unlockOwnerVault(PASSWORD)
    expect(ctx).not.toBeNull()
    expect(await getSetting(ctx!, SETTING_PUBLIC_URL)).toBeNull()
    // The browser is not this edition's, but its rows come in as they are,
    // for a later export to take back whole, and stay unused.
    expect(await findBrowserServer(ctx!)).toBeNull()
    expect(await db().mcpServer.count({ where: { kind: "browser" } })).toBe(1)
  })

  it("brings them in on a self-hosted PCP when asked", async () => {
    const file = await selfHostedExport()
    const { payload, preview } = await readExport(file, EXPORT_PASSWORD, {
      into: "fresh",
    })
    expect(preview.host).not.toBeNull()
    await restoreExport(
      payload,
      { into: "fresh" },
      { restoreHostSettings: true },
    )

    expect(await getHostJson(DDNS_CONFIG_KEY)).toMatchObject({
      subdomain: "ada",
    })
    const ctx = await unlockOwnerVault(PASSWORD)
    expect(await getSetting(ctx!, SETTING_PUBLIC_URL)).toBe(
      "https://pcp.home.example",
    )
  })
})
