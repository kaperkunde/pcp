import {
  extractWWWAuthenticateParams,
  type FetchLike,
} from "@modelcontextprotocol/client"

/**
 * Where a server's own 401 says its protected-resource metadata is (RFC 9728
 * `resource_metadata` in WWW-Authenticate; the MCP authorization spec has a
 * client use it before guessing well-known paths). Nothing here knows a
 * provider by name.
 */

/** Metadata is a small document; more than this is not read. */
export const MAX_RESOURCE_METADATA_BYTES = 64 * 1024

const PROBE = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pcp", version: "0" },
  },
})

/**
 * Asks the server for something without a token, only to read what a 401
 * says: its WWW-Authenticate header. Null when it answers anything else, or
 * the lookup fails (the caller then goes on to the well-known paths). A
 * redirect is the caller's fetch's to refuse.
 */
export async function probeChallenge(
  serverUrl: string,
  fetchFn: FetchLike,
): Promise<Response | null> {
  try {
    const response = await fetchFn(serverUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: PROBE,
      signal: AbortSignal.timeout(10_000),
    })

    await response.body?.cancel().catch(() => {})

    return response.status === 401 ? response : null
  } catch {
    return null
  }
}

/**
 * The `resource_metadata` address of a 401, if PCP may use it. It must be
 * https when the server is (never a downgrade), carry no credentials, and be
 * on the server's own origin: the resource names its own metadata, and a
 * server cannot send PCP to read another site's. That includes any path at
 * the origin (a server at /v1/api/mcp keeps it at /v1/api/mcp/.well-known/…
 * or at the RFC 9728 path alike). Whatever it says is judged afterwards as
 * metadata always is, by the SDK's schema and the resource check.
 */
export function challengedMetadataUrl(
  serverUrl: string,
  response: Pick<Response, "headers"> | null,
): URL | null {
  if (!response) {
    return null
  }

  const { resourceMetadataUrl } = extractWWWAuthenticateParams(
    response as Response,
  )

  if (!resourceMetadataUrl) {
    return null
  }

  try {
    const server = new URL(serverUrl)

    if (
      resourceMetadataUrl.origin !== server.origin ||
      resourceMetadataUrl.username ||
      resourceMetadataUrl.password ||
      resourceMetadataUrl.hash
    ) {
      return null
    }

    return resourceMetadataUrl
  } catch {
    return null
  }
}

/**
 * A fetch whose answers are read at most MAX_RESOURCE_METADATA_BYTES, and
 * which treats a redirect as the failure it is.
 */
export function boundedFetch(fetchFn: FetchLike): FetchLike {
  return async (url, init) => {
    const response = await fetchFn(url, init)

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      return new Response(null, { status: 404 })
    }

    const text = await readBounded(response, MAX_RESOURCE_METADATA_BYTES)

    if (text === null) {
      return new Response(null, { status: 404 })
    }

    return new Response(text, {
      status: response.status,
      headers: response.headers,
    })
  }
}

async function readBounded(
  response: Response,
  limit: number,
): Promise<string | null> {
  const reader = response.body?.getReader()

  if (!reader) {
    return ""
  }

  const chunks: Uint8Array[] = []
  let total = 0

  for (;;) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    total += value.byteLength

    if (total > limit) {
      await reader.cancel().catch(() => {})
      return null
    }

    chunks.push(value)
  }

  return Buffer.concat(chunks).toString("utf8")
}
