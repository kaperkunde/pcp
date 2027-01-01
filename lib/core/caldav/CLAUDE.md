# Calendar accounts

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Calendar
accounts](../../../ARCHITECTURE.md#calendar-accounts).

- Calendar accounts (`lib/core/caldav/`) never read a secret either:
  `upstream.ts` hands in a `DavCredential` (Basic, a bearer header, or an
  OAuth bearer from `credential()`). The sign-in goes only to the typed origin,
  or over `https://` to a host under the typed host's own domain
  (`acceptedAddress`, for iCloud's `p<n>-caldav.icloud.com`), public addresses
  only there; `http://` only to the owner's own network. Redirects are
  followed only while finding the home, on the same origin. A change reads the
  object and writes it back with its ETag (`If-Match`; a new one
  `If-None-Match: *`), changing only what it was asked to, so another app's
  properties stay. Times are turned into instants by PCP (`zones.ts`), never
  through ical.js's global zone registry; what PCP writes names an IANA zone
  with a VTIMEZONE. The tools (`caldav/tools.ts`) are a fixed set, their
  arguments checked before anything connects, left out of a read-only account
  and refused there if called anyway; none takes WebDAV or raw iCalendar, and
  none adds attendees (the server would invite them). An assistant adds an
  account only through `register_server` (kind `caldav`), a permission request
  like a mail account's; only the owner changes one. Add a test for each new
  tool or argument (`caldav/accounts.test.ts`, against `fake-caldav.ts`).
