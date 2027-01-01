# Reports about PCP

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Reports about
PCP](../../../ARCHITECTURE.md#reports-about-pcp).

- Reports about PCP (`lib/core/support/`, the Support page): PCP ships no key
  for a support system. On the owner's press a report goes without one to the
  app of the support page (`support/limits.ts DEFAULT_SUPPORT_PAGE`, `send.ts
pageReportsUrl`), with an email address only as its page showed
  it to them (the one from setup or the Support page is filled in, one typed is
  kept for the next reports only where they left that ticked, one PCP has for
  something else is only offered), or they
  carry it there where PCP cannot send it; or with an address and text secret of the owner's (the
  vault's `support` setting, the owner's alone; the header from `upstream.ts
supportEndpoint`), without which nothing goes by itself. With that key a
  report says `reporterTrusted` only where the owner read it and let it go
  (Send, or their own yes to `send_report`), never where a level, the AI agent
  or `auto` did. Every text
  goes through `scrub.ts`, and leaves only as the owner was shown it
  (`basis`). `report_problem` (an assistant's) only writes one down and links
  the page; called again with the same text it says what came of it. The AI
  agent's (`agent/trouble.ts`) are PCP's own words and facts, never a name,
  with the model's words apart in `details`: where the owner lets them go by
  themselves, `details` never does. Same trouble once, a few a day, and a
  review never fails or waits for one. An assistant handles reports only
  through the tools of PCP Support (`support/server.ts`, kind `support`, an
  ordinary server's tools at the owner's levels, ask to start): `list_reports`,
  `read_report`, `send_report` and `discard_report`, on the reports its own
  token wrote, or every assistant's where the owner said so (`shared`), never
  the owner's or the AI agent's. Sending and discarding take the `version`
  that was read (`basis`), never a text or an address; the request's page
  shows the whole text and where it goes; a report is claimed before it is
  sent, so once, and at most `SUPPORT_ASSISTANT_SENDS_PER_DAY` a day. The
  owner's email address is never in an answer or on a request. One the owner
  wrote, read and sent in the voice app (`voice/problems.ts`, a route and never
  a tool) goes on at once by the same setting, as vouched for, and is kept
  nowhere: its text through `scrub.ts`, its log files (`logs`) as the phone
  showed them, which no other report has. A new field or
  way in gets a test in `support/support.test.ts`, `support/server.test.ts` or
  `voice/problems.test.ts`.
