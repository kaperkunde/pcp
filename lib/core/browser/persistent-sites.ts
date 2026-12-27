import { isIP } from "node:net"

import { siteCovers } from "../browser-secrets"
import { invalid } from "../errors"
import { registrableDomain } from "../registrable-domain"
import { MAX_PERSISTENT_SITES } from "./limits"

/**
 * The sites the owner chose to open in the browser's persistent profile
 * (#205, persistent.ts): a host alone, or with its subdomains within its
 * registrable domain by the public suffix list, the same rule a secret's
 * sites follow (browser-secrets.ts siteCovers), whatever the scheme and
 * port. Pure: the owner's Browser page writes them, nothing else does.
 *
 * Where a tab is (runtime.ts): an address PCP opens in it (an assistant's
 * navigate or tabs open, the owner's Open, a tab reopened) on one of these
 * sites opens in the persistent profile, any other address in the snapshot
 * context; a tab that is in the other one moves, as a reset does, keeping
 * its id. What a page does itself (a link, a redirect, a form, a script, a
 * window it opens) stays in the tab's context: a sign-in runs through
 * several sites in one chain (accounts.google.com, accounts.youtube.com, a
 * country's google.*) and a form's POST cannot be sent again.
 */

export type PersistentSite = {
  /** A host name, lowercase, no trailing dot; or an IP address. */
  host: string
  /** Every host under it too, within its registrable domain. */
  subdomains: boolean
}

/**
 * "Google sign-in" on the Browser page: Google's sign-in and every Google
 * site that uses it (Search Console, Gmail, Drive, Account), and YouTube,
 * whose accounts.youtube.com a Google sign-in passes through.
 */
export const GOOGLE_SIGN_IN_SITES: readonly PersistentSite[] = [
  { host: "google.com", subdomains: true },
  { host: "youtube.com", subdomains: true },
]

function bareHost(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase()
}

/** Whether a site covers a host, by siteCovers's rule on https origins. */
function covers(site: PersistentSite, host: string): boolean {
  if (site.host === host) return true
  if (!site.subdomains || isIP(host) || isIP(site.host)) return false
  return siteCovers(
    { origin: `https://${site.host}`, subdomains: true },
    `https://${host}`,
  )
}

/** Whether a page at this address opens in the persistent profile. */
export function usesPersistentProfile(
  sites: readonly PersistentSite[],
  address: string | URL,
): boolean {
  if (sites.length === 0) return false
  let url: URL

  try {
    url = typeof address === "string" ? new URL(address) : address
  } catch {
    return false
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false
  const host = bareHost(url.hostname)
  return host !== "" && sites.some((site) => covers(site, host))
}

const HOST_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

/** One site as the owner wrote it: "host", "*.host", or an address. */
function parseOne(raw: string | PersistentSite): PersistentSite | null {
  let subdomains = typeof raw === "string" ? false : raw.subdomains
  let text = (typeof raw === "string" ? raw : raw.host).trim()

  if (!text) return null

  if (text.startsWith("*.")) {
    subdomains = true
    text = text.slice(2)
  }

  let host: string

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL

    try {
      url = new URL(text)
    } catch {
      throw invalid(`"${text.slice(0, 100)}" is not a site's address.`)
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw invalid(
        `The browser opens http:// and https:// sites only, not ${url.protocol}.`,
      )
    }

    if (url.username || url.password) {
      throw invalid("A site has no user name or password in it.")
    }

    host = bareHost(url.hostname)
  } else {
    host = bareHost(text)
  }

  if (!isIP(host) && !HOST_NAME.test(host)) {
    throw invalid(`"${text.slice(0, 100)}" is not a site's name.`)
  }

  if (subdomains && (isIP(host) || registrableDomain(host) === null)) {
    throw invalid(
      `${host} cannot stand for its subdomains: only a name with a registrable domain can (not an IP address, localhost or a public suffix such as co.uk).`,
    )
  }

  return { host, subdomains }
}

/**
 * The owner's sites, checked: each once (a site written twice keeps its
 * first), at most MAX_PERSISTENT_SITES.
 */
export function parsePersistentSites(
  list: readonly (string | PersistentSite)[],
): PersistentSite[] {
  const sites: PersistentSite[] = []

  for (const raw of list) {
    const site = parseOne(raw)
    if (site && !sites.some((kept) => kept.host === site.host)) sites.push(site)
  }

  if (sites.length > MAX_PERSISTENT_SITES) {
    throw invalid(
      `Name at most ${MAX_PERSISTENT_SITES} sites for the persistent profile.`,
    )
  }

  return sites
}

/** A site as the Browser page names it. */
export function persistentSiteLabel(site: PersistentSite): string {
  return site.subdomains ? `${site.host} and its subdomains` : site.host
}
