/** Bounds on reports about PCP (lib/core/support/). */

/** The public page reports go to unless the owner sets another. */
export const DEFAULT_SUPPORT_PAGE = "https://support.kaperkun.de/kaperkunde/pcp"

export const SUPPORT_MAX_URL_CHARS = 500

/**
 * What the owner or an assistant may write. The support page and Kaido's
 * API take 10,000 characters, with PCP's own lines under the text.
 */
export const SUPPORT_MAX_TEXT_CHARS = 8_000

/** The longest email address Kaido takes. */
export const SUPPORT_MAX_EMAIL_CHARS = 254

/** What the AI agent may add in its own words. */
export const SUPPORT_MAX_DETAILS_CHARS = 1_000

/** Troubles the AI agent may note in one review, and in a vault in a day. */
export const SUPPORT_AGENT_PER_REVIEW = 2
export const SUPPORT_AGENT_PER_DAY = 5

/** Reports one token may make in a day. */
export const SUPPORT_ASSISTANT_PER_DAY = 10

export const SUPPORT_DAY_MS = 24 * 60 * 60_000

/** How long PCP keeps a report, and so knows the same trouble again. */
export const SUPPORT_KEEP_MS = 90 * SUPPORT_DAY_MS

export const SUPPORT_SEND_TIMEOUT_MS = 10_000

/** A send that is still marked running past this is a crash's. */
export const SUPPORT_STALE_SEND_MS = 60_000

export const SUPPORT_MAX_RESPONSE_BYTES = 64 * 1024

/** Reports listed on the page. */
export const SUPPORT_LISTED = 30
