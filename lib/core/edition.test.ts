import { afterEach, describe, expect, it, vi } from "vitest"

import {
  checkEditionConfig,
  edition,
  EditionConfigError,
  featureOn,
  FEATURES,
  features,
  HOSTED_CAPS,
  HOSTED_FEATURES,
  hostedCaps,
  isHosted,
  NotInEditionError,
  notInEditionMessage,
  parseFeatures,
  parseLimits,
  requireFeature,
} from "./edition"
import { isPcpError } from "./errors"
import { familyNotInEdition, refusalOf } from "./tools/family"
import {
  ERROR_META_KEY,
  errorCodeOf,
  errorOutcome,
  notInEdition,
  toCallToolResult,
} from "./tools/outcome"

afterEach(() => {
  vi.unstubAllEnvs()
})

function hosted(extra: Record<string, string> = {}) {
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_FEATURES", extra.PCP_FEATURES ?? "")
  vi.stubEnv("PCP_LIMITS", extra.PCP_LIMITS ?? "")
}

describe("edition", () => {
  it("is self-hosted when PCP_EDITION is unset, with every feature and no caps", () => {
    vi.stubEnv("PCP_EDITION", "")
    vi.stubEnv("PCP_FEATURES", "browser=off")
    vi.stubEnv("PCP_LIMITS", '{"logDays": 30}')

    expect(edition()).toBe("self")
    expect(isHosted()).toBe(false)
    for (const feature of FEATURES) {
      expect(featureOn(feature)).toBe(true)
    }
    expect(hostedCaps()).toBeNull()
    expect(() => requireFeature("browser")).not.toThrow()
  })

  it("reads self and hosted whatever their case", () => {
    vi.stubEnv("PCP_EDITION", " Self ")
    expect(edition()).toBe("self")
    vi.stubEnv("PCP_EDITION", "HOSTED")
    expect(edition()).toBe("hosted")
  })

  it("refuses an edition it does not know rather than run without limits", () => {
    vi.stubEnv("PCP_EDITION", "hostd")
    expect(() => edition()).toThrow(EditionConfigError)
    expect(() => checkEditionConfig()).toThrow(/PCP_EDITION/)
  })

  it("has hosted round 1's table when hosted", () => {
    hosted()
    expect(edition()).toBe("hosted")
    expect(features()).toEqual({
      browser: false,
      publishedPages: false,
      fileSharing: false,
      privateAddresses: false,
      updates: false,
      hostSettings: false,
      sandbox: false,
      ssh: true,
      services: true,
    })
    expect(hostedCaps()).toEqual(HOSTED_CAPS)
  })

  it("follows the environment as it changes", () => {
    hosted({ PCP_FEATURES: "ssh=off" })
    expect(featureOn("ssh")).toBe(false)
    vi.stubEnv("PCP_FEATURES", "ssh=on")
    expect(featureOn("ssh")).toBe(true)
  })
})

describe("PCP_FEATURES", () => {
  it("turns hosted features on and off per plan", () => {
    expect(parseFeatures("ssh=off, services=OFF,browser=on")).toEqual({
      ...HOSTED_FEATURES,
      ssh: false,
      services: false,
      browser: true,
    })
    expect(parseFeatures("")).toEqual(HOSTED_FEATURES)
    expect(parseFeatures(undefined)).toEqual(HOSTED_FEATURES)
    expect(parseFeatures(" , ssh=off ,")).toEqual({
      ...HOSTED_FEATURES,
      ssh: false,
    })
  })

  it.each([
    ["ssh", /name=on or name=off/],
    ["ssh=yes", /name=on or name=off/],
    ["shell=on", /not a feature/],
    ["ssh=on,ssh=off", /twice/],
    ["Browser=on", /not a feature/],
  ])("refuses %s", (raw, message) => {
    expect(() => parseFeatures(raw)).toThrow(EditionConfigError)
    expect(() => parseFeatures(raw)).toThrow(message)
  })

  it("stops a hosted PCP with a bad value", () => {
    hosted({ PCP_FEATURES: "everything=on" })
    expect(() => checkEditionConfig()).toThrow(EditionConfigError)
  })
})

describe("PCP_LIMITS", () => {
  it("is the hosted caps when unset", () => {
    expect(parseLimits(undefined)).toEqual(HOSTED_CAPS)
    expect(parseLimits("  ")).toEqual(HOSTED_CAPS)
  })

  it("takes each field over the hosted caps", () => {
    const caps = parseLimits(
      JSON.stringify({
        resources: { storeMb: 10_240, programsAtOnce: 4 },
        webFetch: { requestsPerDay: 100 },
        logDays: 90,
      }),
    )

    expect(caps).toEqual({
      resources: {
        ...HOSTED_CAPS.resources,
        storeMb: 10_240,
        programsAtOnce: 4,
      },
      webFetch: { ...HOSTED_CAPS.webFetch, requestsPerDay: 100 },
      keptTotalMb: HOSTED_CAPS.keptTotalMb,
      logDays: 90,
    })
  })

  it("keeps the hosted caps within the bounds a setting may have", () => {
    expect(() => parseLimits(JSON.stringify(HOSTED_CAPS))).not.toThrow()
  })

  it.each([
    ["not json", "{", /not JSON/],
    ["an unknown field", '{"cpu": 2}', /PCP_LIMITS/],
    ["an unknown resource", '{"resources": {"gpuMb": 2}}', /resources/],
    ["a fraction", '{"resources": {"programsAtOnce": 1.5}}', /programsAtOnce/],
    [
      "below a bound",
      '{"resources": {"programMemoryMb": 1}}',
      /programMemoryMb/,
    ],
    ["above a bound", '{"logDays": 100000}', /logDays/],
    ["a string", '{"keptTotalMb": "1024"}', /keptTotalMb/],
    [
      "a negative floor",
      '{"webFetch": {"minIntervalMs": -1}}',
      /minIntervalMs/,
    ],
  ])("refuses %s", (_label, raw, message) => {
    expect(() => parseLimits(raw)).toThrow(EditionConfigError)
    expect(() => parseLimits(raw)).toThrow(message)
  })

  it("stops a hosted PCP with a bad value", () => {
    hosted({ PCP_LIMITS: "[]" })
    expect(() => checkEditionConfig()).toThrow(EditionConfigError)
  })
})

describe("refusing a feature that is off", () => {
  const message =
    "This PCP is hosted by pcp.gg, which does not offer the browser yet."

  it("says so in a plain sentence", () => {
    expect(notInEditionMessage("browser")).toBe(message)
    expect(notInEditionMessage("hostSettings")).toBe(
      "This PCP is hosted by pcp.gg, which manages this setting for you.",
    )
    for (const feature of FEATURES.filter((f) => f !== "hostSettings")) {
      expect(notInEditionMessage(feature)).toMatch(
        /^This PCP is hosted by pcp\.gg, which does not offer .+ yet\.$/,
      )
    }
  })

  it("throws a PcpError from requireFeature only where it is off", () => {
    hosted()
    expect(() => requireFeature("ssh")).not.toThrow()
    expect(() => requireFeature("browser")).toThrow(NotInEditionError)

    try {
      requireFeature("browser")
    } catch (error) {
      expect(isPcpError(error)).toBe(true)
      expect((error as NotInEditionError).feature).toBe("browser")
      expect((error as Error).message).toBe(message)
    }
  })

  it("answers a tool with the not_in_edition code", () => {
    const result = toCallToolResult(notInEdition("browser"))

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: "text", text: message }])
    expect(errorCodeOf(result)).toBe("not_in_edition")
  })

  it("keeps the code when a tool's run throws one", () => {
    const result = toCallToolResult(
      errorOutcome(new NotInEditionError("browser")),
    )

    expect(errorCodeOf(result)).toBe("not_in_edition")
    expect(result.content).toEqual([{ type: "text", text: message }])
  })

  it("answers a family's tool with the not_in_edition code", () => {
    const direct = familyNotInEdition("ssh")
    const thrown = refusalOf(new NotInEditionError("ssh"), "run_command")

    for (const result of [direct, thrown]) {
      expect(result?.isError).toBe(true)
      expect((result?._meta?.[ERROR_META_KEY] as { code: string }).code).toBe(
        "not_in_edition",
      )
    }
  })
})
