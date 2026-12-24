/** What a published page may hold (lib/core/pages/). */

/** Files of one page, after what is left out. */
export const MAX_PAGE_FILES = 1000
/** One page's files together; never more than the largest file PCP takes. */
export const MAX_PAGE_BYTES = 100 * 1024 * 1024
/** Entries a zip may list, folders and what is left out included. */
export const MAX_ZIP_ENTRIES = 10_000
/** Folders inside folders. */
export const MAX_PAGE_DEPTH = 32
/** Pages a vault keeps at once. */
export const MAX_PAGES = 100
export const MAX_PAGE_TITLE_CHARS = 120
export const MAX_PAGE_DAYS = 365
