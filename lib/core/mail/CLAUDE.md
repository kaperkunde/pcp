# Mail accounts

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Mail accounts](../../../ARCHITECTURE.md#mail-accounts).
Related rules: [lib/core/gate/CLAUDE.md](../gate/CLAUDE.md).

- Mail accounts (`lib/core/mail/`) never read a secret: `upstream.ts` hands
  in a `MailCredential` (the header, the login, or an OAuth bearer from
  `credential()`, renewed through `endpointToken` like an API endpoint's). Mail travels encrypted only (TLS, or STARTTLS that
  is required, never optional); a JMAP session's API, download and upload
  addresses are taken only on the session URL's origin, and redirects are not
  followed. An attachment sent is a kept result of the token's own, read
  before anything connects. An IMAP account keeps one signed-in session for
  its calls (`mail/imap-pool.ts`, as the SSH pool does: opened only by a call
  that hands in the login, at most `IMAP_MAX_CONNECTIONS` per account, idled
  out, dropped when broken, when the address or login changes or when a
  raised time limit needs a longer socket timeout, never
  reopened by a timer); other than that it lists mailbox names without STATUS
  (counts only for `list_mailboxes`), logs out for at most 3 seconds, and
  keeps its call timings and the server's own [ALERT]/BYE lines in memory
  only (`mail/diagnostics.ts`, scrubbed, never on disk or in the request
  log). A server's refusal about rate is an Error with `pcpThrottle`
  (`lib/core/throttle-signal.ts`); an answer whose IMAP lines were marked
  `[THROTTLED]` (`noticeThrottle`) is kept and only slows the account's
  calls down (`slow`), also one that comes back after its time limit. A
  pooled session survives a throttled account's slow NOOP and idle gaps
  (`mail/limits.ts`), so its slow sign-in is not paid on every call. Nothing deletes mail for good: delete moves to the Trash. An
  assistant adds one only through `register_server` (kind `jmap` or `imap`),
  a permission request like any new server: the owner types the password or
  token in on PCP's page or connects it, the assistant never sees a value, and
  the JMAP address is looked at with no credential, public addresses only,
  no redirect followed. Only the owner changes an account. Add a test for
  each new `register_server` argument (`lib/core/register-rules.test.ts`,
  `register-server.test.ts`). A new mail tool goes in
  `mail/tools.ts`, for both protocols where they allow, with its arguments
  checked before anything connects, and is left out of a read-only account
  and refused there if called anyway.
- A request to send or draft an email names the address it goes from
  (`mail/sender.ts`), and the call is held to it once allowed. What chooses
  the address is `mail/identity.ts` alone, for the request and the email; a
  new tool that writes an email goes in `hasSender`, with a test
  (`sender.test.ts`).
