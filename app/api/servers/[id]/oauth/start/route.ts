import { redirect } from "next/navigation"

import { failedSignInPage, startOAuth } from "@/lib/core/oauth"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireSession } from "@/lib/server/session"

export const dynamic = "force-dynamic"

/**
 * Begins connecting an OAuth server: PCP discovers the authorization
 * server, registers itself if it must, and sends the browser to sign in.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const { ctx } = await requireSession()
  let destination: string

  try {
    const result = await startOAuth(ctx, id, {
      publicUrl: await publicUrlFor(ctx, request),
    })
    destination =
      "redirectTo" in result ? result.redirectTo : `/servers/${id}?connected=1`
  } catch (error) {
    console.error("[oauth] start failed", { id, error })
    destination = failedSignInPage(id, error)
  }

  redirect(destination)
}
