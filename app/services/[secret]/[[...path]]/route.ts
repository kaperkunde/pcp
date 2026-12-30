import { publicService } from "@/lib/server/public-services"

/**
 * A service's public address (lib/core/services/publication.ts): every
 * request goes to the service as it came, and its answer back as it streams.
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const GET = publicService
export const HEAD = publicService
export const POST = publicService
export const PUT = publicService
export const PATCH = publicService
export const DELETE = publicService
export const OPTIONS = publicService
