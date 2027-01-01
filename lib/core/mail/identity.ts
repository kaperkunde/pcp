/**
 * Which address an email goes from, chosen in one place: by the account when
 * it writes the email (jmap.ts, imap.ts), and by sender.ts when the owner is
 * asked about it first.
 */

/**
 * The JMAP identity an email goes from: the one named, else the one with the
 * From address the owner set, else the account's first. Undefined when the
 * one named is not there, or there is none.
 */
export function pickIdentity<T extends { id?: unknown; email?: unknown }>(
  identities: readonly T[],
  named: string | undefined,
  from: string | null | undefined,
): T | undefined {
  if (named) {
    return identities.find((candidate) => candidate.id === named)
  }

  const wanted = from?.toLowerCase()

  return (
    identities.find(
      (candidate) =>
        typeof candidate.email === "string" &&
        candidate.email.toLowerCase() === wanted,
    ) ?? identities[0]
  )
}

/** An IMAP account's From address: the one the owner set, or the user name. */
export function imapFrom(
  from: string | null | undefined,
  username: string | null | undefined,
): string | null {
  return from ?? (username?.includes("@") ? username : null)
}
