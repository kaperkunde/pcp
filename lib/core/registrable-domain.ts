import { parse as parseHost } from "tldts"

/**
 * A host's registrable domain by the public suffix list, its private part
 * too (github.io's users, a cloud's buckets are each their own): example.com
 * for login.example.com, example.co.uk for www.example.co.uk. Null for an
 * IP address, a name with no registrable domain (localhost) or a public
 * suffix itself (co.uk, github.io).
 */
export function registrableDomain(host: string): string | null {
  const parsed = parseHost(host, { allowPrivateDomains: true })

  return parsed.isIp ? null : (parsed.domain ?? null)
}
