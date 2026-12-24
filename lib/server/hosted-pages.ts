import "server-only"

/**
 * Requests for published pages, per address: a page of many files takes one
 * each, and several visitors may share an address.
 */
export const PAGE_RATE_LIMIT = { max: 3000, windowMs: 60_000 }

const MESSAGES: Record<number, string> = {
  404: "There is no page here: it was removed, it expired, or the link is not complete.",
  416: "That range is not in the file.",
  429: "Too many requests. Wait a minute.",
  500: "Something went wrong. Try again.",
}

/** Why a published page is not shown, in plain text. */
export function pageProblem(
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(MESSAGES[status], {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  })
}
