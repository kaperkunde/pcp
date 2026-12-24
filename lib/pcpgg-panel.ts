import type { NetworkOverview } from "@/lib/core/network/runtime"

/**
 * The one state of the pcp.gg panel in Settings (and the setup step), worked
 * out from what PCP reports and whether the owner's form is being sent. The
 * panel shows only the controls its state calls for, and what the owner typed
 * lives in the component, so no state loses it.
 */

export type PcpggPanel =
  | { kind: "not_connected" }
  | { kind: "connecting"; name: string | null }
  | { kind: "connected"; name: string | null }
  | {
      kind: "failed"
      /** Why, in words for the owner. */
      reason: string
      /** What a retry asks: the connection, or the certificate again. */
      retry: "connect" | "https"
      /** The key was refused: a new one is the way on. */
      keyRefused: boolean
      name: string | null
      /** When PCP tries by itself again; null when it does not. */
      retryAt: string | null
    }

export function pcpggPanel(
  pcpgg: NetworkOverview["pcpgg"],
  sending = false,
): PcpggPanel {
  if (sending) {
    return { kind: "connecting", name: pcpgg?.name ?? null }
  }

  if (!pcpgg) {
    return { kind: "not_connected" }
  }

  const { name } = pcpgg

  if (pcpgg.state === "rejected") {
    return {
      kind: "failed",
      reason: pcpgg.error ?? "pcp.gg did not accept the connection key.",
      retry: "connect",
      keyRefused: true,
      name,
      retryAt: null,
    }
  }

  if (pcpgg.state === "offline") {
    return {
      kind: "failed",
      reason: pcpgg.error ?? "pcp.gg did not answer.",
      retry: "connect",
      keyRefused: false,
      name,
      retryAt: pcpgg.retryAt,
    }
  }

  if (pcpgg.state === "online" && pcpgg.httpsTurnedOff) {
    return {
      kind: "failed",
      reason: pcpgg.httpsTurnedOff.error,
      retry: "https",
      keyRefused: false,
      name,
      retryAt: null,
    }
  }

  return pcpgg.state === "online" && pcpgg.https
    ? { kind: "connected", name }
    : { kind: "connecting", name }
}

/** The grey line under "pcp.gg". */
export function pcpggSummary(panel: PcpggPanel): string {
  switch (panel.kind) {
    case "not_connected":
      return "Not connected"
    case "connecting":
      return "Connecting…"
    case "connected":
      return panel.name ? `Connected at ${panel.name}` : "Connected"
    case "failed":
      return panel.keyRefused
        ? "Failed: key not accepted"
        : panel.retry === "https"
          ? "Failed: no certificate"
          : "Failed: offline"
  }
}

/** The controls a state shows, and only those. */
export function pcpggControls(panel: PcpggPanel) {
  return {
    // The connection key and the tick: to connect, and to try a failed
    // connection again (a certificate that failed has no key to give).
    form:
      panel.kind === "not_connected" ||
      (panel.kind === "failed" && panel.retry === "connect"),
    // A certificate that failed is tried again on its own.
    retryHttps: panel.kind === "failed" && panel.retry === "https",
    disconnect: panel.kind !== "not_connected",
    // PCP asks again by itself while the state is Connecting or Failed
    // and offline; the panel follows along.
    follow:
      panel.kind === "connecting" ||
      (panel.kind === "failed" && panel.retryAt !== null),
  }
}
