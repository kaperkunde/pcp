import "server-only"

import {
  forwardToPublished,
  PUBLIC_SERVICE_PATH,
} from "@/lib/core/services/publication"

import { publicUrlWithoutSession } from "./public-url"

/**
 * Requests for a service's public address (lib/core/services/publication.ts),
 * from anyone who has it: no session and no token of PCP's.
 */

const SEGMENT = PUBLIC_SERVICE_PATH.slice(1)

/** /services/<secret>/<the service's own path>, as it came. */
export async function publicService(request: Request): Promise<Response> {
  const { pathname, search } = new URL(request.url)
  const [, , secret = "", ...rest] = pathname.split("/")

  return forwardToPublished(request, {
    secret,
    path: `/${rest.join("/")}${search}`,
    publicUrl: await publicUrlWithoutSession(request),
  })
}

/**
 * Where a client looks for what a service says of its own sign-in: the
 * well-known document before the path (RFC 8414 and RFC 9728), as in
 * /.well-known/oauth-protected-resource/services/<secret>/mcp, which is the
 * service's own /.well-known/oauth-protected-resource/mcp. Null for a path
 * that is no service's.
 */
export async function publicServiceDiscovery(
  request: Request,
): Promise<Response | null> {
  const { pathname, search } = new URL(request.url)
  const [, wellKnown, document, segment, secret, ...rest] = pathname.split("/")

  if (segment !== SEGMENT || !secret) {
    return null
  }

  return forwardToPublished(request, {
    secret,
    path: `/${[wellKnown, document, ...rest].join("/")}${search}`,
    publicUrl: await publicUrlWithoutSession(request),
  })
}
