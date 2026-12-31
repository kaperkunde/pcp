import { PCP_VERSION } from "../version"
import { isOwnAddress } from "../openapi/address"
import { discard, readCapped } from "../openapi/http"
import { send, type SendOptions } from "../openapi/transport"
import { SUPPORT_MAX_RESPONSE_BYTES } from "./limits"

/**
 * Sends one report to a Kaido (its intake API): with the owner's own key
 * (POST /api/v1/reports, the header made in upstream.ts supportEndpoint), or
 * without one to the app of a support page (POST
 * /api/v1/apps/<org>/<app>/reports). What the other side says is untrusted:
 * only its issue number, its outcome and the field it misses are read.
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

/**
 * Where the app of a support page takes reports without a key, read off the
 * page's address (https://<kaido>/<org>/<app>). Null for any other address:
 * the owner takes a report there themselves.
 */
export function pageReportsUrl(page: string): string | null {
  const url = new URL(page)
  const app = /^\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/i.exec(url.pathname)

  return app ? `${url.origin}/api/v1/apps/${app[1]}/${app[2]}/reports` : null
}

/** That address as an endpoint: no key, and the reach of one with a key. */
export function pageEndpoint(url: string): SupportEndpoint {
  return {
    url,
    headers: {},
    sendOptions: {
      publicOnly: true,
      addressCheck: (address, port) => !isOwnAddress(address, port),
    },
  }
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

function pageRefusal(status: number, field: unknown): string {
  if (status === 400 && field === "email") {
    return "The support page needs an email address it can write to. Fill in yours and send it again."
  }

  switch (status) {
    case 403:
      return "The support page refused the report (HTTP 403)."
    case 404:
    case 405:
      return `The support page takes no reports from PCP (HTTP ${status}). Copy the report and open the page instead.`
    case 429:
      return "The support page takes no more reports right now (HTTP 429). Try again in ten minutes, or later."
    default:
      return `The support page answered HTTP ${status}, so the report did not arrive. Try again, or copy it and open the page.`
  }
}

/** Posts a report; the same `sendKey` again is the same report to Kaido. */
async function post(
  endpoint: SupportEndpoint,
  body: Record<string, string | boolean>,
  sendKey: string,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await send(
      endpoint.url,
      {
        method: "POST",
        headers: {
          ...endpoint.headers,
          "Idempotency-Key": sendKey,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": `PCP/${PCP_VERSION}`,
        },
        body: JSON.stringify(body),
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
}

/** The answer as JSON, or nothing for one that does not read. */
async function readAnswer(
  response: Response,
): Promise<{ [key: string]: unknown }> {
  try {
    const { bytes } = await readCapped(response, SUPPORT_MAX_RESPONSE_BYTES)
    const answer: unknown = JSON.parse(bytes.toString("utf8"))
    return answer && typeof answer === "object" ? { ...answer } : {}
  } catch {
    return {}
  }
}

function issueNumber(issue: unknown): number | null {
  return typeof issue === "number" && Number.isSafeInteger(issue) && issue > 0
    ? issue
    : null
}

/**
 * With the owner's key. `vouched`: the owner read this report and let it go,
 * so it says `reporterTrusted`, which counts only where an admin of that
 * Kaido allowed the key to say so.
 */
export async function requestReport(
  endpoint: SupportEndpoint,
  { vouched, ...report }: { reporter: string; text: string; vouched: boolean },
  sendKey: string,
  signal: AbortSignal,
): Promise<{ issue: number | null; merged: boolean }> {
  let response = await post(
    endpoint,
    vouched ? { ...report, reporterTrusted: true } : report,
    sendKey,
    signal,
  )

  // A Kaido from before that field refuses a report that has it.
  if (vouched && response.status === 400) {
    await discard(response)
    response = await post(endpoint, report, sendKey, signal)
  }

  if (response.status < 200 || response.status >= 300) {
    await discard(response)
    throw new SupportError(refusal(response.status))
  }

  // It arrived; its number is a nicety.
  const answer = await readAnswer(response)
  return {
    issue: issueNumber(answer.issue),
    merged: answer.outcome === "merged",
  }
}

/**
 * Without a key. `confirm`: a link was mailed to the address, and "arrives"
 * means that the report reaches the team only once it is opened.
 */
export async function requestPageReport(
  endpoint: SupportEndpoint,
  report: { text: string; email?: string },
  sendKey: string,
  signal: AbortSignal,
): Promise<{ issue: number | null; confirm: "arrives" | "updates" | null }> {
  const response = await post(endpoint, report, sendKey, signal)
  const answer = await readAnswer(response)

  if (response.status !== 201) {
    throw new SupportError(pageRefusal(response.status, answer.field))
  }

  const issue = issueNumber(answer.issue)

  if (answer.outcome === "received") {
    return { issue, confirm: null }
  }

  // The page's address is the owner's to type, so it may be no Kaido at all.
  if (answer.outcome !== "confirm_email") {
    throw new SupportError(
      "The support page did not say that the report arrived. Copy the report and open the page instead.",
    )
  }

  if (issue !== null) {
    return { issue, confirm: answer.mailed === false ? null : "updates" }
  }

  if (answer.mailed === false) {
    throw new SupportError(
      "The support page could not mail you the link that confirms your address, so the report did not arrive. Try again, or copy it and open the page.",
    )
  }

  return { issue, confirm: "arrives" }
}
