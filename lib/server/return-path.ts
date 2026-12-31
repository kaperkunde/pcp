/**
 * Where to go on to after signing in, when a page sent the owner to /login
 * first: a page of the dashboard, or PCP's sign-in page for assistants
 * (/oauth/authorize, with its query). The parameter is in a link anyone can
 * send, so it never leads off the site, nor to a route handler or another
 * page that is not on the list.
 */

const AUTHORIZE_PATH = "/oauth/authorize"
const HOME_PATH = "/home"

/** The page asked for, as proxy.ts hands it to `requireSession`. */
export const REQUESTED_PATH_HEADER = "x-pcp-requested-path"

/** The folders of app/(dashboard), which proxy.ts's matcher names too. */
export const DASHBOARD_SECTIONS: readonly string[] = [
  "browser",
  "files",
  "home",
  "log",
  "memories",
  "permissions",
  "plugins",
  "secrets",
  "servers",
  "settings",
  "skills",
  "support",
  "tokens",
]

export function returnPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) {
    return null
  }

  let url: URL

  try {
    url = new URL(value, "http://pcp.invalid")
  } catch {
    return null
  }

  if (url.origin !== "http://pcp.invalid") {
    return null
  }

  // The path as the URL parser reads it, so ".." cannot leave a section.
  const allowed =
    url.pathname === AUTHORIZE_PATH
      ? value.startsWith(`${AUTHORIZE_PATH}?`)
      : DASHBOARD_SECTIONS.includes(url.pathname.split("/")[1])

  return allowed ? `${url.pathname}${url.search}` : null
}

/** Whether a return path is an assistant's sign-in, which /login explains. */
export function isAssistantSignIn(next: string | null): boolean {
  return next?.startsWith(`${AUTHORIZE_PATH}?`) ?? false
}

/** /login, going on to the page asked for; home is where it goes anyway. */
export function loginPath(requested: unknown): string {
  const next = returnPath(requested)

  return next && next !== HOME_PATH
    ? `/login?next=${encodeURIComponent(next)}`
    : "/login"
}
