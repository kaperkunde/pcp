import { PCP_VERSION } from "../version"
import { discard, readCapped } from "../openapi/http"
import { send, type SendOptions } from "../openapi/transport"
import { SUPPORT_MAX_RESPONSE_BYTES } from "./limits"

/**
 * Sends one report to a Kaido (its intake API, POST /api/v1/reports) with
 * the owner's own key. The header is made in upstream.ts supportEndpoint;
 * what the other side says is untrusted and only its issue number is read.
 */

export type SupportEndpoint = {
  url: string
  headers: Record<string, string>
  sendOptions: SendOptions
}

/** A failed send, in PCP's words. */
export class SupportError extends Error {}

export function reportsUrl(base: string): string {
  return `${base.replace(/\/+$/, "")}/api/v1/reports`
}

function refusal(status: number): string {
  switch (status) {
    case 401:
      return "The support system refused the key (HTTP 401). Choose another under Where reports go."
    case 403:
      return "The support system refused the report (HTTP 403). PCP sends no email address: allow anonymous reports in the app's settings there."
    case 429:
      return "The support system takes no more reports right now (HTTP 429). Try again later."
    default:
      return `The support system answered HTTP ${status}, so the report did not arrive.`
  }
}

export async function requestReport(
  endpoint: SupportEndpoint,
  report: { reporter: string; text: string },
  signal: AbortSignal,
): Promise<{ issue: number | null }> {
  let response: Response

  try {
    response = await send(
      endpoint.url,
      {
        method: "POST",
        headers: {
          ...endpoint.headers,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": `PCP/${PCP_VERSION}`,
        },
        body: JSON.stringify(report),
        signal,
      },
      endpoint.sendOptions,
    )
  } catch {
    // What the transport said may name the address: never repeated.
    throw new SupportError(
      signal.aborted
        ? "The support system did not answer in time, so the report may not have arrived."
        : "The support system could not be reached.",
    )
  }

  if (response.status < 200 || response.status >= 300) {
    await discard(response)
    throw new SupportError(refusal(response.status))
  }

  // It arrived; its number is a nicety.
  try {
    const { bytes } = await readCapped(response, SUPPORT_MAX_RESPONSE_BYTES)
    const { issue } = JSON.parse(bytes.toString("utf8")) as { issue?: unknown }
    return {
      issue:
        typeof issue === "number" && Number.isSafeInteger(issue) && issue > 0
          ? issue
          : null,
    }
  } catch {
    return { issue: null }
  }
}
