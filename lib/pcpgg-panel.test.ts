import { describe, expect, it } from "vitest"

import type { NetworkOverview } from "@/lib/core/network/runtime"

import { pcpggControls, pcpggPanel, pcpggSummary } from "./pcpgg-panel"

type Link = NonNullable<NetworkOverview["pcpgg"]>

const https = {} as NonNullable<Link["https"]>

function link(over: Partial<Link>): Link {
  return {
    keyHint: "pcpgg_abcd…",
    state: "connecting",
    name: "alice.pcp.gg",
    error: null,
    retryAt: null,
    https: null,
    httpsTurnedOff: null,
    ...over,
  }
}

describe("the pcp.gg panel's one state", () => {
  it("is not connected without a saved key, with the form only", () => {
    const panel = pcpggPanel(null)
    expect(panel).toEqual({ kind: "not_connected" })
    expect(pcpggSummary(panel)).toBe("Not connected")
    expect(pcpggControls(panel)).toEqual({
      form: true,
      retryHttps: false,
      disconnect: false,
      follow: false,
    })
  })

  it("is connecting while the form is sent, whatever was shown before", () => {
    const panel = pcpggPanel(link({ state: "rejected", error: "No." }), true)
    expect(panel.kind).toBe("connecting")
    expect(pcpggControls(panel)).toMatchObject({ form: false, follow: true })
  })

  it("is connecting while pcp.gg or the certificate is not ready", () => {
    expect(pcpggPanel(link({ state: "connecting" })).kind).toBe("connecting")
    expect(pcpggPanel(link({ state: "online" })).kind).toBe("connecting")
  })

  it("is connected once online with HTTPS, with Disconnect only", () => {
    const panel = pcpggPanel(link({ state: "online", https }))
    expect(panel).toEqual({ kind: "connected", name: "alice.pcp.gg" })
    expect(pcpggSummary(panel)).toBe("Connected at alice.pcp.gg")
    expect(pcpggControls(panel)).toEqual({
      form: false,
      retryHttps: false,
      disconnect: true,
      follow: false,
    })
  })

  it("is failed with the reason when the key is refused", () => {
    const panel = pcpggPanel(link({ state: "rejected", error: "Not valid." }))
    expect(panel).toMatchObject({
      kind: "failed",
      reason: "Not valid.",
      keyRefused: true,
    })
    expect(pcpggControls(panel)).toMatchObject({
      form: true,
      retryHttps: false,
      disconnect: true,
      follow: false,
    })
  })

  it("is failed and follows along while offline", () => {
    const panel = pcpggPanel(
      link({ state: "offline", error: "No answer.", retryAt: "2026-01-01" }),
    )
    expect(panel).toMatchObject({ kind: "failed", reason: "No answer." })
    expect(pcpggSummary(panel)).toBe("Failed: offline")
    expect(pcpggControls(panel)).toMatchObject({ form: true, follow: true })
  })

  it("is failed with only a retry when the certificate was refused", () => {
    const panel = pcpggPanel(
      link({
        state: "online",
        httpsTurnedOff: { domain: "alice.pcp.gg", error: "Refused.", at: "x" },
      }),
    )
    expect(panel).toMatchObject({ kind: "failed", retry: "https" })
    expect(pcpggControls(panel)).toEqual({
      form: false,
      retryHttps: true,
      disconnect: true,
      follow: false,
    })
  })

  it("never shows the key form and Try again now together", () => {
    for (const over of [
      { state: "rejected" as const },
      { state: "offline" as const },
      { state: "online" as const, https },
      {
        state: "online" as const,
        httpsTurnedOff: { domain: null, error: "e", at: "x" },
      },
    ]) {
      const controls = pcpggControls(pcpggPanel(link(over)))
      expect(controls.form && controls.retryHttps).toBe(false)
    }
  })
})
