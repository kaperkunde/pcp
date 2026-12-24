import { Readable } from "node:stream"

import { checkRateLimit } from "@kaperkunde/security"

import { openPageFile, PAGE_CSP } from "@/lib/core/pages/pages"
import { clientIp } from "@/lib/server/client-ip"
import { PAGE_RATE_LIMIT, pageProblem } from "@/lib/server/hosted-pages"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * One file of a published page (lib/core/pages/). Every answer carries the
 * sandbox, so its HTML (or SVG) has an origin of its own even when opened
 * without PCP's page around it. That origin is "null", and the page's own
 * modules, fonts and fetches need CORS: any origin may read these files,
 * which anyone with the link can anyway.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!checkRateLimit(`page:${await clientIp()}`, PAGE_RATE_LIMIT).allowed) {
    return pageProblem(429)
  }

  try {
    const { id } = await params
    const at = pathOf(new URL(request.url).pathname)
    const file =
      at === null
        ? null
        : await openPageFile(id, at, request.headers.get("range"))

    if (!file) {
      return pageProblem(404)
    }

    // Next takes the slash off a folder's address, and the links in its
    // index.html are relative to the folder.
    if ("index" in file) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/pages/${id}/site/${file.index.split("/").map(encodeURIComponent).join("/")}`,
          "Cache-Control": "no-store",
        },
      })
    }

    if ("unsatisfiable" in file) {
      return pageProblem(416, {
        "Content-Range": `bytes */${file.unsatisfiable}`,
      })
    }

    return new Response(
      Readable.toWeb(file.stream) as ReadableStream<Uint8Array>,
      {
        status: file.partial ? 206 : 200,
        headers: {
          "Content-Type": file.type,
          "Content-Length": String(file.length),
          "Content-Security-Policy": PAGE_CSP,
          "Access-Control-Allow-Origin": "*",
          "Accept-Ranges": "bytes",
          // Short: a page the owner removes is gone soon.
          "Cache-Control": "private, max-age=60",
          "X-Robots-Tag": "noindex, nofollow",
          ...(file.partial
            ? {
                "Content-Range": `bytes ${file.offset}-${file.offset + file.length - 1}/${file.size}`,
              }
            : {}),
        },
      },
    )
  } catch (error) {
    console.error("[pages] could not serve a page's file", error)
    return pageProblem(500)
  }
}

/** The file's path, from the address as it came: /pages/<id>/site/<path>. */
function pathOf(pathname: string): string | null {
  try {
    return pathname.split("/").slice(4).map(decodeURIComponent).join("/")
  } catch {
    return null
  }
}
