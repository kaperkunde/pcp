import { checkRateLimit } from "@kaperkunde/security"

import { openPage, PAGE_SANDBOX } from "@/lib/core/pages/pages"
import { clientIp } from "@/lib/server/client-ip"
import { PAGE_RATE_LIMIT, pageProblem } from "@/lib/server/hosted-pages"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * A published page (lib/core/pages/), for anyone with its link: no session,
 * the random id is the credential. This is PCP's own small page around it,
 * with nothing of the published one but its title: the page itself is in a
 * sandboxed frame (./site/), and hosted-page/shell.js hands it the visitor's
 * location once the browser allowed that here. A route handler, not a page:
 * none of PCP's app, styles or scripts belongs on it.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!checkRateLimit(`page:${await clientIp()}`, PAGE_RATE_LIMIT).allowed) {
    return pageProblem(429)
  }

  try {
    const { id } = await params
    const page = await openPage(id)

    if (!page) {
      return pageProblem(404)
    }

    const src = `/pages/${id}/site/${encodeURIComponent(page.entry)}`

    return new Response(
      `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(page.title)}</title>
<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100vh;height:100dvh}</style>
</head>
<body>
<iframe title="${escapeHtml(page.title)}" sandbox="${PAGE_SANDBOX}" allow="fullscreen; clipboard-write; web-share; autoplay; accelerometer; gyroscope; magnetometer" data-src="${escapeHtml(src)}"></iframe>
<script src="/hosted-page/shell.js"></script>
</body>
</html>
`,
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        },
      },
    )
  } catch (error) {
    console.error("[pages] could not open a page", error)
    return pageProblem(500)
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}
