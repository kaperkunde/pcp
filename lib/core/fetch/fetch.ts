import {
  decodeBody,
  htmlToMarkdown,
  isHtml,
  looksLikeHtml,
  sliceText,
} from "@kaperkunde/mcp/web"
import type { CallToolResult } from "@modelcontextprotocol/server"

import { PcpError } from "../errors"
import { ExitAddressError, type ExitDialer } from "../exits/dial"
import { httpSignal, type Throttle } from "../throttle-signal"
import {
  AddressBlockedError,
  isOwnAddress,
  isPublicAddress,
  privateAddressHint,
} from "../openapi/address"
import {
  decodeUtf8,
  isJson,
  isText,
  mediaType,
  statusLine,
} from "../openapi/call"
import { describeFetchError, discard, readCapped } from "../openapi/http"
import { send, type SendOptions } from "../openapi/transport"
import { PCP_VERSION } from "../version"
import { CHALLENGE_LINE, isChallenge } from "./challenge"
import { hardPageReason, type HardPageReason } from "./hard-page"
import {
  DEFAULT_FETCH_LENGTH,
  FETCH_ACCEPT,
  FETCH_TIMEOUT_MS,
  MAX_FETCH_REDIRECTS,
  MAX_FETCH_RESPONSE_BYTES,
} from "./limits"
import type { FetchArgs } from "./request"
import { siteKey } from "./rules"

/**
 * Sends one web_fetch request and turns the answer into a tool result.
 *
 * Public addresses only, unless the owner allowed private ones for the token
 * (a "private" line, fetch/rules.ts): the name is resolved by PCP and every
 * address it answers with is checked as the socket connects
 * (openapi/transport.ts), so a page cannot be used to reach the owner's own
 * network behind their back. PCP's own address is never reached, allowed or
 * not. No secret is read and no cookie is kept: what goes out is what the
 * assistant wrote, with PCP's user agent.
 *
 * Redirects are followed by hand and only within the site the owner decided
 * about. One to another site ends the call with where it pointed, so that
 * site gets its own decision when the assistant fetches it.
 *
 * A site that answers with a check of its visitors (challenge.ts) is said to
 * have done so, in the text and in `challenged`, so the caller can read it
 * again through the browser (web-fetch.ts, browser/solve.ts).
 */

const USER_AGENT = `pcp/${PCP_VERSION} (web_fetch)`
const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** A web_fetch answer, and whether the site checked its visitors instead. */
export type FetchAnswer = {
  result: CallToolResult
  /** The site answered with its check (`cf-mitigated: challenge`). */
  challenged: boolean
  /** The site asked PCP to slow down (lib/core/throttle-signal.ts). */
  throttle?: Throttle | null
  /** The bytes of the page it answered. */
  bytes?: number
  /** The site refused a GET (403 or 451, not JSON) with no check to pass. */
  refused?: boolean
  /** The page reads as hard to read as text (fetch/hard-page.ts). */
  hard?: HardPageReason
}

export type FetchOptions = Pick<SendOptions, "addressCheck"> & {
  /** The owner allowed private addresses for the token. */
  allowPrivate?: boolean
  /** PCP's own address, which is refused whatever the levels say. */
  publicUrl?: string
  /**
   * Waits for the site's turn before each request it sends, every redirect
   * followed on the site included (lib/core/pacing/), and answers the
   * tool error to give when that turn is too far off; null to go ahead.
   */
  pace?: (site: string) => Promise<CallToolResult | null>
  /**
   * The exit the request leaves through (lib/core/exits/), its redirects
   * on the site included: the name is looked up and every address checked
   * from the exit's side, with the token's private line.
   */
  exit?: ExitDialer
}

/** The check every address a request connects to passes. */
export function addressCheckFor(
  allowPrivate: boolean,
): (address: string, port: number) => boolean {
  // PCP's own address can be a public one (a server's interface): it is
  // refused either way.
  return allowPrivate
    ? (address, port) => !isOwnAddress(address, port)
    : (address, port) =>
        isPublicAddress(address) && !isOwnAddress(address, port)
}

/** Whether an address is PCP's own public one (its site). */
export function isPcpSite(url: URL, publicUrl: string | undefined): boolean {
  if (!publicUrl) {
    return false
  }

  try {
    return siteKey(url) === siteKey(new URL(publicUrl))
  } catch {
    return false
  }
}

function result(text: string, isError: boolean): CallToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  }
}

function answer(text: string, isError: boolean): FetchAnswer {
  return { result: result(text, isError), challenged: false }
}

/**
 * Adds a line to an answer's lead (the lines in front of the page), or at
 * its end when it has none.
 */
export function withNote(answer: CallToolResult, note: string): CallToolResult {
  const content = answer.content.map((part, index) => {
    if (index !== 0 || part.type !== "text") {
      return part
    }

    const split = part.text.indexOf("\n\n")

    return {
      ...part,
      text:
        split === -1
          ? `${part.text}\n${note}`
          : `${part.text.slice(0, split)}\n${note}${part.text.slice(split)}`,
    }
  })

  return { ...answer, content }
}

function headersFor(args: FetchArgs): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: FETCH_ACCEPT,
    ...args.headers,
  }

  if (args.body !== undefined && !headers["content-type"]) {
    let json = false

    try {
      JSON.parse(args.body)
      json = true
    } catch {
      json = false
    }

    headers["content-type"] = json
      ? "application/json"
      : "text/plain; charset=utf-8"
  }

  return headers
}

export async function fetchWeb(
  args: FetchArgs,
  {
    addressCheck,
    allowPrivate = false,
    publicUrl,
    pace,
    exit,
  }: FetchOptions = {},
): Promise<FetchAnswer> {
  // Started once the first request may go: a wait for the site's turn is
  // not the site being slow.
  let signal: AbortSignal | undefined
  const site = siteKey(new URL(args.url))
  const check = addressCheck ?? addressCheckFor(allowPrivate)
  const dial = exit
    ? (host: string, port: number, abort?: AbortSignal) =>
        exit.dial(host, port, { allowPrivate, signal: abort })
    : undefined
  const through = exit ? ` through the exit ${exit.name}` : ""

  if (isPcpSite(new URL(args.url), publicUrl)) {
    throw new PcpError(
      "forbidden",
      `${site} is PCP's own address, which web_fetch never reaches.`,
    )
  }
  const headers = headersFor(args)
  let url = new URL(args.url)
  let method = args.method
  let body = args.body

  for (let hop = 0; ; hop++) {
    let response: Response
    const paced = pace ? await pace(site) : null

    if (paced) {
      return { result: paced, challenged: false }
    }

    signal ??= AbortSignal.timeout(FETCH_TIMEOUT_MS)

    try {
      response = await send(
        url.toString(),
        { method, headers, body, signal },
        { publicOnly: true, addressCheck: check, dial },
      )
    } catch (error) {
      if (error instanceof ExitAddressError) {
        throw new PcpError("forbidden", error.message)
      }

      if (error instanceof AddressBlockedError) {
        throw new PcpError(
          "forbidden",
          allowPrivate
            ? `${error.host} is, or resolves to, PCP's own address, which web_fetch never reaches.`
            : `${error.host} is, or resolves to, a private or local address, which the owner has not allowed for this token. ${privateAddressHint("They can allow private addresses on the token's page in PCP.")}`,
        )
      }

      throw new PcpError(
        "upstream",
        `${url.host} could not be reached${through}: ${describeFetchError(error, FETCH_TIMEOUT_MS)}.`,
      )
    }

    const location = REDIRECTS.has(response.status)
      ? response.headers.get("location")
      : null

    if (location === null) {
      return readAnswer(response, url, args)
    }

    await discard(response)
    let next: URL

    try {
      next = new URL(location, url)
    } catch {
      return answer(
        `${statusLine(response)}: ${url} redirects to an address PCP cannot read.`,
        true,
      )
    }

    next.hash = ""

    if (
      (next.protocol !== "https:" && next.protocol !== "http:") ||
      next.username ||
      next.password
    ) {
      return answer(
        `${statusLine(response)}: ${url} redirects to an address web_fetch does not follow (${next.protocol}).`,
        true,
      )
    }

    if (siteKey(next) !== site) {
      return answer(otherSite(statusLine(response), url, next), false)
    }

    if (hop >= MAX_FETCH_REDIRECTS) {
      return answer(
        `${url} redirected more than ${MAX_FETCH_REDIRECTS} times; give the final address.`,
        true,
      )
    }

    // What browsers do: a 303 is always fetched with GET, and a 301 or 302
    // after a POST too. 307 and 308 repeat the request as it was.
    if (
      response.status === 303 ||
      (method === "POST" &&
        (response.status === 301 || response.status === 302))
    ) {
      method = method === "HEAD" ? "HEAD" : "GET"
      body = undefined
      delete headers["content-type"]
    }

    url = next
  }
}

/** What web_fetch says of a redirect to another site, which it does not follow. */
export function otherSite(
  status: string,
  from: URL | string,
  to: URL | string,
) {
  return `${status}: ${from} redirects to ${to}, which is another site. PCP follows redirects only within a site, so the owner decides about that one on its own: call web_fetch with ${to} to continue.`
}

async function readAnswer(
  response: Response,
  url: URL,
  args: FetchArgs,
): Promise<FetchAnswer> {
  let read: { bytes: Buffer; truncated: boolean }

  try {
    read = await readCapped(response, MAX_FETCH_RESPONSE_BYTES)
  } catch (error) {
    throw new PcpError(
      "upstream",
      `${url.host} stopped answering: ${describeFetchError(error, FETCH_TIMEOUT_MS)}.`,
    )
  }

  const challenged = isChallenge(response.headers)
  const type = mediaType(response)
  const contentType = response.headers.get("content-type") ?? ""
  const { bytes, truncated } = read
  const html = isHtml(type) || (type === "" && looksLikeHtml(bytes))
  const textual = html || isJson(type) || isText(type)
  const unlabelledText = type === "" && !html && decodeUtf8(bytes) !== null

  const presented = presentPageWith(
    {
      url: url.toString(),
      status: statusLine(response),
      ok: response.status >= 200 && response.status < 300,
      notes: challenged ? [CHALLENGE_LINE] : [],
      type,
      html,
      text:
        bytes.length > 0 && (textual || unlabelledText)
          ? decodeBody(bytes, contentType, html)
          : null,
      bytes: bytes.length,
      truncated,
    },
    args,
  )

  return {
    challenged,
    // A GET refused outright; a JSON answer asks for a key, not a bot's exit.
    refused:
      !challenged &&
      args.method === "GET" &&
      !isJson(type) &&
      (response.status === 403 || response.status === 451),
    throttle: httpSignal(response.status, response.headers, url.host),
    bytes: bytes.length,
    ...(presented.hard ? { hard: presented.hard } : {}),
    result: presented.result,
  }
}

/** A page as web_fetch reads it, from the network or from the browser. */
export type PageRead = {
  url: string
  /** The status line: "HTTP 200 OK". */
  status: string
  ok: boolean
  /** Lines said after the status. */
  notes?: string[]
  /** The media type as labelled, lower case; "" when unlabelled. */
  type: string
  html: boolean
  /** The text, or null when it is not text (or there is none). */
  text: string | null
  /** How many bytes came. */
  bytes: number
  truncated: boolean
  /** Said after the type: where the text came from, when not the network. */
  source?: string
}

/**
 * The answer web_fetch gives for a page: the lines in front (address,
 * status, title, type, length) and the part of the text asked for, HTML as
 * Markdown unless `raw`.
 */
export function presentPage(
  page: PageRead,
  args: Pick<FetchArgs, "raw" | "startIndex" | "maxLength">,
): CallToolResult {
  return presentPageWith(page, args).result
}

/** presentPage, and why the page reads as hard, when it does. */
export function presentPageWith(
  page: PageRead,
  args: Pick<FetchArgs, "raw" | "startIndex" | "maxLength">,
): { result: CallToolResult; hard: HardPageReason | null } {
  const hard: { reason: HardPageReason | null } = { reason: null }
  const result = presentOne(page, args, hard)

  return { result, hard: hard.reason }
}

function presentOne(
  page: PageRead,
  args: Pick<FetchArgs, "raw" | "startIndex" | "maxLength">,
  hard: { reason: HardPageReason | null },
): CallToolResult {
  const { ok, type, html, truncated } = page
  const lead = [
    `URL: ${page.url}`,
    `Status: ${page.status}`,
    ...(page.notes ?? []),
  ]
  const source = page.source ? ` (${page.source})` : ""

  if (page.bytes === 0) {
    return result(`${lead.join("\n")}\n\n(no content)`, !ok)
  }

  if (page.text === null) {
    lead.push(`Type: ${type || "unlabelled binary data"}`)
    return result(
      `${lead.join("\n")}\n\n(The page is ${page.bytes}${truncated ? "+" : ""} bytes of ${type || "binary data"}; web_fetch passes on HTML, text and JSON only.)`,
      !ok,
    )
  }

  let text = page.text
  let kind = type || (html ? "text/html" : "text/plain")

  if (html && !args.raw) {
    try {
      const converted = htmlToMarkdown(text, page.url)

      if (converted.title) {
        lead.push(`Title: ${converted.title}`)
      }

      hard.reason = hardPageReason(text, converted.markdown)
      text = converted.markdown
      kind = `${kind}, as Markdown`
    } catch {
      kind = `${kind}, as HTML (PCP could not convert it)`
    }
  } else if (isJson(type) && !truncated) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2)
    } catch {
      // Not the JSON it claimed to be; pass the text on as it is.
    }
  }

  lead.push(`Type: ${kind}${source}`)

  if (truncated) {
    lead.push(
      `PCP read the first ${MAX_FETCH_RESPONSE_BYTES / 1024 / 1024} MB of the answer only.`,
    )
  }

  const slice = sliceText(
    text,
    args.startIndex ?? 0,
    args.maxLength ?? DEFAULT_FETCH_LENGTH,
  )

  if (slice.total === 0) {
    return result(`${lead.join("\n")}\n\n(no text)`, !ok)
  }

  if ((args.startIndex ?? 0) >= slice.total) {
    lead.push(
      `start_index ${args.startIndex} is past the end: the text has ${slice.total} characters.`,
    )
    return result(lead.join("\n"), true)
  }

  lead.push(
    slice.end < slice.total
      ? `Characters ${slice.start} to ${slice.end} of ${slice.total}; call again with start_index ${slice.end} for the rest.`
      : slice.start > 0
        ? `Characters ${slice.start} to ${slice.end} of ${slice.total}: the end.`
        : `${slice.total} characters.`,
  )

  return result(`${lead.join("\n")}\n\n${slice.part}`, !ok)
}
