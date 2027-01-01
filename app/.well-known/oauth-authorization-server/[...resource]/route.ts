import { preflight } from "@/lib/server/oauth-endpoints"
import { publicServiceDiscovery } from "@/lib/server/public-services"

/**
 * What a service with a public address says of its own authorization server,
 * for a client that puts the address's path after the well-known one. PCP's
 * own document is at the bare oauth-authorization-server address.
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: Request): Promise<Response> {
  return (
    (await publicServiceDiscovery(request)) ??
    new Response("Not found", { status: 404 })
  )
}

export const OPTIONS = preflight
