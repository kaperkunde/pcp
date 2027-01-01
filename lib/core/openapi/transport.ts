import http from "node:http"
import https from "node:https"
import { isIP, type Socket } from "node:net"
import { pipeline, Readable, type Duplex } from "node:stream"
import tls from "node:tls"

import { NotPublicError, publicLookup } from "@kaperkunde/security/net"

import {
  AddressBlockedError,
  bareHostname,
  isPublicAddress,
  privateAddressesAllowed,
  withEditionWall,
} from "./address"

/**
 * How a request leaves PCP. Normally that is fetch. For an endpoint that
 * only reaches public addresses it is a plain node:http(s) request whose
 * name lookup is checked: the address that is checked is the address the
 * socket connects to, so a name that answers with a public address to a
 * check and a private one to the connection (DNS rebinding) cannot get
 * through. An IP literal never goes through a lookup, so it is checked up
 * front.
 *
 * On a hosted PCP (lib/core/edition.ts, no private addresses) every request
 * takes the checked path, whatever its options say, and an address passes
 * only if it is public as well as passing the caller's own check: a
 * caller's `addressCheck` can narrow that, never widen it. A `dial` is
 * left as it is: it never connects from PCP's machine (an exit checks from
 * its own side, exits/check.ts; a service is reached through the SSH
 * connection, whose own connection was checked, ssh/client.ts).
 *
 * Neither path follows redirects: both hand the 3xx back to the caller.
 * checkedFetch can follow them, for an MCP server, by sending each hop again
 * through the same check.
 */

export type SendOptions = {
  /** Refuse private, loopback and link-local addresses. */
  publicOnly?: boolean
  /**
   * Replaces the address check: web_fetch's when the owner allowed private
   * addresses, and tests of the transport itself. Called with the address
   * the socket would connect to and the port.
   */
  addressCheck?: (address: string, port: number) => boolean
  /**
   * Connects somewhere else than from PCP's machine: web_fetch through an
   * exit (lib/core/exits/dial.ts), which resolves the name and checks every
   * address itself, from the exit's side; or a service's endpoint or MCP
   * server through the SSH connection to the port it publishes on its SSH
   * server (services.ts serviceDial). It hands back the raw connection;
   * TLS (with the URL's host as SNI and for the certificate) is laid over
   * it here. Replaces the lookup and `addressCheck`, with or without
   * `publicOnly`.
   */
  dial?: (host: string, port: number, signal?: AbortSignal) => Promise<Duplex>
}

export type SendInit = {
  method?: string
  headers?: Record<string, string>
  /** Bytes go as they are (see asBytes in crypto.ts for a Buffer). */
  body?:
    | string
    | Uint8Array<ArrayBuffer>
    /** Sent as it is read; only with a `dial`. */
    | Readable
  signal?: AbortSignal
}

const NO_BODY = new Set([204, 205, 304])

/** What a reason phrase may contain for Response to take it. */
const SAFE_REASON = /^[\t\x20-\x7e\x80-\xff]*$/

export async function send(
  rawUrl: string,
  init: SendInit,
  options: SendOptions = {},
): Promise<Response> {
  // The hosted wall: from PCP's own machine, public addresses only.
  const wall = !options.dial && !privateAddressesAllowed()

  if (init.body instanceof Readable && !options.dial) {
    throw new TypeError("Only a dialed request streams its body.")
  }

  if (!options.publicOnly && !options.dial && !wall) {
    return fetch(rawUrl, {
      method: init.method,
      headers: init.headers,
      body: init.body as Exclude<SendInit["body"], Readable>,
      signal: init.signal,
      redirect: "manual",
      cache: "no-store",
    })
  }

  const check = options.addressCheck ?? isPublicAddress

  return sendPinned(
    new URL(rawUrl),
    init,
    wall ? withEditionWall(check) : check,
    options.dial,
  )
}

/**
 * The request's socket from a dial (an exit): the raw connection, with
 * TLS over it for https, the certificate checked against the URL's host.
 */
function dialedConnection(
  url: URL,
  dial: NonNullable<SendOptions["dial"]>,
  signal: AbortSignal | undefined,
): http.RequestOptions["createConnection"] {
  const host = bareHostname(url)
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80)

  return (_options, callback) => {
    dial(host, port, signal).then(
      (raw) => {
        if (url.protocol !== "https:") {
          callback(null, raw as Socket)
          return
        }

        const secure = tls.connect({
          socket: raw as Socket,
          host,
          // An IP address is no server name: no SNI, but still checked.
          ...(isIP(host) ? {} : { servername: host }),
          ALPNProtocols: ["http/1.1"],
        })
        callback(null, secure)
      },
      (error: Error) => callback(error, undefined as unknown as Socket),
    )
    return undefined
  }
}

function sendPinned(
  url: URL,
  init: SendInit,
  allowed: (address: string, port: number) => boolean,
  dial?: SendOptions["dial"],
): Promise<Response> {
  const host = bareHostname(url)
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80)

  if (!dial && isIP(host) && !allowed(host, port)) {
    return Promise.reject(new AddressBlockedError(host, host))
  }

  // The check rides on the socket's own lookup: a name is refused unless
  // every address it resolves to is allowed at this port.
  const lookup = publicLookup({
    allow: (address) => allowed(address, port),
  })

  return new Promise<Response>((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http
    const request = transport.request(
      url,
      {
        method: init.method ?? "GET",
        headers: { "accept-encoding": "identity", ...init.headers },
        signal: init.signal,
        ...(dial
          ? { createConnection: dialedConnection(url, dial, init.signal) }
          : { lookup, agent: false }),
      },
      (res) => {
        // This runs as an event listener: an exception here would not reach
        // the promise, which would then wait out the timeout with the socket
        // held. Anything a hostile server can make it throw is turned into a
        // rejection instead.
        try {
          const status = res.statusCode ?? 502

          // Response only takes 200 to 599; a 101 without an upgrade, or a
          // made-up 999, is a server that is not speaking HTTP properly.
          if (status < 200 || status > 599) {
            throw new Error(`the server answered with HTTP ${status}`)
          }

          const headers = new Headers()
          for (const [name, value] of Object.entries(res.headers)) {
            try {
              if (Array.isArray(value)) {
                for (const item of value) headers.append(name, item)
              } else if (value !== undefined) {
                headers.set(name, value)
              }
            } catch {
              // A header Headers will not hold is dropped, not fatal.
            }
          }

          const body = NO_BODY.has(status) ? null : webBody(res)

          if (body === null) {
            res.resume()
          }

          resolve(
            new Response(body, {
              status,
              statusText: SAFE_REASON.test(res.statusMessage ?? "")
                ? (res.statusMessage ?? "")
                : "",
              headers,
            }),
          )
        } catch (error) {
          res.destroy()
          reject(error)
        }
      },
    )

    request.on("error", (error) =>
      reject(
        error instanceof NotPublicError
          ? new AddressBlockedError(error.host, "")
          : error,
      ),
    )

    if (init.body instanceof Readable) {
      // A failure on either side reaches request's own "error" above.
      pipeline(init.body, request, () => {})
    } else {
      request.end(init.body)
    }
  })
}

/**
 * An answer's body as a web stream, read as the reader asks for it. Not
 * Readable.toWeb: a body cancelled there (a redirect or an error answer
 * let go of) can still be written to by data already on its way, which
 * throws where nothing catches it.
 */
function webBody(res: http.IncomingMessage): ReadableStream<Uint8Array> {
  let over = false

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        res.on("data", (chunk: Buffer) => {
          if (over) {
            return
          }

          controller.enqueue(chunk)

          if ((controller.desiredSize ?? 0) <= 0) {
            res.pause()
          }
        })
        res.once("end", () => {
          if (!over) {
            over = true
            controller.close()
          }
        })
        res.on("error", (error) => {
          if (!over) {
            over = true
            controller.error(error)
          }
        })
        res.once("close", () => {
          if (!over) {
            over = true
            controller.error(
              new Error("the connection closed before the answer ended"),
            )
          }
        })
      },
      pull() {
        res.resume()
      },
      cancel() {
        over = true
        res.destroy()
      },
    },
    { highWaterMark: 16 },
  )
}

/** fetch's shape, as the MCP SDK takes it for its requests. */
export type FetchLike = (
  url: string | URL,
  init?: RequestInit,
) => Promise<Response>

/** As many redirects as fetch follows before it gives up. */
const MAX_REDIRECTS = 20

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** What describes a body: dropped when a redirect turns the request into a GET. */
const BODY_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
]

/** What fetch drops when a redirect leaves the origin. */
const CROSS_ORIGIN_DROPPED = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
]

/** A request body as send takes it: text or bytes, nothing else. */
function bodyOf(
  body: RequestInit["body"],
  headers: Record<string, string>,
): SendInit["body"] {
  if (body === undefined || body === null) {
    return undefined
  }

  if (typeof body === "string") {
    headers["content-type"] ??= "text/plain;charset=UTF-8"
    return body
  }

  if (body instanceof URLSearchParams) {
    headers["content-type"] ??=
      "application/x-www-form-urlencoded;charset=UTF-8"
    return body.toString()
  }

  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const view = ArrayBuffer.isView(body)
      ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      : new Uint8Array(body)

    // A copy, on an ArrayBuffer of its own.
    return new Uint8Array(view)
  }

  throw new TypeError("PCP sends a request body as text or bytes only.")
}

/**
 * fetch over send, for the MCP SDK (a server's transport and its OAuth
 * requests): every request is checked as send checks it. With
 * `followRedirects` a redirect is followed as fetch follows one (a 303, or a
 * 301 or 302 after a POST, becomes a GET without its body; leaving the origin
 * drops the Authorization and Cookie headers), each hop a request of its own
 * that is checked again, so a redirect cannot lead past the check. Without
 * it, the 3xx comes back to the caller, as from send. A request's own
 * `redirect` counts as it does for fetch: with "manual" the 3xx comes back
 * whatever `followRedirects` says, and "error" refuses it. The SDK's
 * transport sends "manual" and follows redirects itself, within the server's
 * origin only, so the headers a server is signed in to with stay there.
 */
export function checkedFetch(
  options: SendOptions,
  { followRedirects = false }: { followRedirects?: boolean } = {},
): FetchLike {
  return async (input, init) => {
    let url = new URL(String(input))
    let method = (init?.method ?? "GET").toUpperCase()
    const headers = Object.fromEntries(new Headers(init?.headers))
    let body = bodyOf(init?.body, headers)
    const signal = init?.signal ?? undefined
    const redirect = init?.redirect ?? "follow"

    for (let hops = 0; ; hops++) {
      const response = await send(
        url.toString(),
        { method, headers, body, signal },
        options,
      )
      const location = response.headers.get("location")

      if (
        !REDIRECTS.has(response.status) ||
        location === null ||
        redirect === "manual" ||
        (redirect === "follow" && !followRedirects)
      ) {
        return response
      }

      await response.body?.cancel().catch(() => {})

      if (redirect === "error") {
        throw new TypeError("unexpected redirect")
      }

      if (hops >= MAX_REDIRECTS) {
        throw new TypeError("redirect count exceeded")
      }

      const next = new URL(location, url)

      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new TypeError("a redirect led to an address that is not http(s)")
      }

      if (
        (response.status === 303 && method !== "GET" && method !== "HEAD") ||
        ((response.status === 301 || response.status === 302) &&
          method === "POST")
      ) {
        method = "GET"
        body = undefined

        for (const name of BODY_HEADERS) delete headers[name]
      }

      if (next.origin !== url.origin) {
        for (const name of CROSS_ORIGIN_DROPPED) delete headers[name]
      }

      url = next
    }
  }
}
