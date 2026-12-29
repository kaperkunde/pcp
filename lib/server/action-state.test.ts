import { afterEach, describe, expect, it, vi } from "vitest"

import { notInEditionMessage, requireFeature } from "@/lib/core/edition"
import { PcpError } from "@/lib/core/errors"

import { guarded, refuseNotInEdition } from "./action-state"

afterEach(() => {
  vi.unstubAllEnvs()
})

function hosted() {
  vi.stubEnv("PCP_EDITION", "hosted")
  vi.stubEnv("PCP_FEATURES", "")
  vi.stubEnv("PCP_LIMITS", "")
}

describe("guarded", () => {
  const message =
    "This PCP is hosted by pcp.gg, which does not offer the browser yet."

  it("turns a PcpError into the form's error", async () => {
    expect(
      await guarded(async () => {
        throw new PcpError("conflict", "Taken.")
      }),
    ).toEqual({ status: "error", error: "Taken.", code: "conflict" })
  })

  it("answers a Server Action with the not_in_edition code", async () => {
    hosted()

    expect(
      await guarded(async () => {
        requireFeature("updates")
        return {}
      }),
    ).toEqual({
      status: "error",
      error: notInEditionMessage("updates"),
      code: "not_in_edition",
    })
    expect(refuseNotInEdition("browser")).toEqual({
      status: "error",
      error: message,
      code: "not_in_edition",
    })
  })
})
