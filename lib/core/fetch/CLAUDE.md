# Web fetch

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Web fetch](../../../ARCHITECTURE.md#web-fetch). Related
rules: [lib/core/browser/CLAUDE.md](../browser/CLAUDE.md).

- Web fetch (`lib/core/fetch/`, `lib/core/web-fetch.ts`) reaches public
  addresses, and private ones only where the owner allowed them for the
  token (a `private` line in `web_fetch_rule`, never an assistant's to set
  or ask for), never PCP's own address (`isOwnAddress`), never reads a secret, never sends a header PCP owns
  or one that carries a credential, and never follows a redirect to another
  site: that site gets its own decision. A site the token has no line for
  gets one of its own on first sight, so the owner sees every site it tried.
  Those lines (`met-sites.ts`) make room by themselves, the longest unused
  first, and are cleared by the owner or a `met_sites_clear` request
  (`clear_sites`); a line that decides anything never is, and no count of
  lines ever refuses a site.
  Its limits go in `fetch/limits.ts`. Sites stay out of the request log.
  A site that answers `cf-mitigated: challenge` is read again through the
  vault's browser (`browser/solve.ts`): GET only, in a context of its own that
  starts from none of the vault's sign-ins and is saved nowhere, the same site
  only, the token's lines deciding as before. The sign-ins (`browser_profile`)
  are never used for a web_fetch.
