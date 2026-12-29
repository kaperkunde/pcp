import { Readable } from "node:stream"

import { isPcpError } from "@/lib/core/errors"
import { dispositionOf } from "@/lib/core/permission-files"
import { LOCKED_CSP } from "@/lib/core/storage/browse"
import { openStorageZip } from "@/lib/core/upstream"
import { publicUrlFor } from "@/lib/server/public-url"
import { currentSession } from "@/lib/server/session"
import { isSameOrigin } from "@kaperkunde/security"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * All of PCP's own store as one zip, for the owner's Files page
 * (lib/core/storage/zip.ts): each file decrypted as the zip is read, kept
 * nowhere. A route handler for the store download's reason
 * (../download/route.ts), with the same checks: the request came from PCP's
 * own page and the owner is signed in.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!isSameOrigin(request)) {
    return problem(403, "That request did not come from PCP's own page.")
  }

  const session = await currentSession()

  if (!session) {
    return problem(401, "Sign in first.")
  }

  const { id } = await params

  try {
    const zip = await openStorageZip(session.ctx, id, {
      publicUrl: await publicUrlFor(session.ctx),
    })

    return new Response(
      Readable.toWeb(zip.stream) as ReadableStream<Uint8Array>,
      {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": dispositionOf("attachment", zip.name),
          "Content-Security-Policy": LOCKED_CSP,
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        },
      },
    )
  } catch (error) {
    if (isPcpError(error)) {
      return problem(
        error.code === "not_found"
          ? 404
          : error.code === "forbidden"
            ? 403
            : 400,
        error.message,
      )
    }

    return problem(502, "PCP could not read the files.")
  }
}

function problem(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  })
}
