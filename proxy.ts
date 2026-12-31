import { NextResponse, type NextRequest } from "next/server"

import { REQUESTED_PATH_HEADER } from "@/lib/server/return-path"

/**
 * Tells a dashboard page its own address, which Next.js gives no layout or
 * page, so `requireSession` can send the owner back to it after signing in.
 * It decides nothing: who may see a page is `requireSession`'s alone.
 */
export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers)
  const { pathname, search } = request.nextUrl
  headers.set(REQUESTED_PATH_HEADER, `${pathname}${search}`)

  return NextResponse.next({ request: { headers } })
}

export const config = {
  matcher: [
    {
      // The folders of app/(dashboard) (DASHBOARD_SECTIONS). Next.js reads
      // this at build time, so it has to be written out here.
      source:
        "/(browser|files|home|log|memories|permissions|plugins|secrets|servers|settings|skills|support|tokens)/:path*",
      // Never a form's post: Next.js keeps only the first 10 MB of a body
      // for the page once a proxy ran, and an uploaded schema or export is
      // larger (next.config.ts serverActions.bodySizeLimit).
      missing: [
        { type: "header", key: "next-action" },
        { type: "header", key: "content-type" },
      ],
    },
  ],
}
