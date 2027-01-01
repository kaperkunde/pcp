# Design

How PCP's owner pages look and behave, and why. The primitives come from
`@kaperkunde/ui` (kaperkunde/common-public), whose `themes/pcp.css` holds
PCP's palette, and carry the look with PCP's own widgets in `components/`;
this file is what they cannot say on their own: when to use which, what
goes where, and the rules a new page follows. A primitive that needs to
change is changed in the package, for every site that draws with it.
Copy (the words) follows CLAUDE.md › Copy.

## Principles

1. **Simple first, powerful one click down.** Each page shows what the owner
   uses every week. What they set once and rarely look at again sits under a
   disclosure or on a page of its own, never removed: no feature is lost to
   make a page simpler.
2. **Opinionated defaults.** Every choice has a default that is right for
   most people, and the page says so ("Recommended", or a grey line under
   the control). The owner should be able to accept every default and end
   up safe.
3. **One primary action per view.** One teal button per page or sheet, the
   thing the page is for. Everything else is grey or plain text.
4. **What needs the owner comes first.** A request waiting for an answer, a
   server that needs signing in again: amber, at the top, with the button
   that settles it.
5. **The owner reads what an assistant proposed in full.** Simplicity never
   hides what is about to happen: a program, an address, a secret's place
   is shown whole on the page that asks.

## Navigation

The sidebar (`components/app-sidebar.tsx`) has two groups:

- **Every day:** Home, Servers, Assistants, Memories, Skills, Files (every
  store and its file browser), and Browser below Files while the browser is
  added and enabled.
- **Now and then:** Secrets, Log, Settings, Support (reports about PCP, and
  where they go: the setting sits with them, not under Settings).

At the bottom: the update notice, the owner's name and **Lock**. The bell
next to the logo lists what is waiting; Home shows the same count. On a
narrow window (under 768px) the sidebar becomes a bar across the top with
the items in one scrolling row; the bell and **Lock** stand 24px apart there,
so a missed tap does not lock, and a long version is cut short first.

A page under another (a server's page under Servers) has a back link above
its title, not an entry in the sidebar. The browser is the exception once
it is added and enabled: its tabs (who opened them, who has them) are worth
one click, so it has an item of its own and its page (the tabs view, with
the tab chosen there live) highlights Browser. Before that it is only a kind of server: the page where
it is added highlights Servers and links back to them.

"Assistants" is the menu's name for API tokens: each assistant connects
with a token of its own. Inside the pages the thing is still called an "API
token" where the token itself is meant (creating, revoking, copying it).

## Pages

`PageColumn` (`@kaperkunde/ui/page`) sets the width: the layout's
960px for lists and Home, `narrow` (820px) for one thing's page and for
Settings. Sections stand 32px apart.

A page starts with `PageHeader`: an optional back link, an optional icon
tile (on one server's page), the title (28–30px, bold), one grey line, and
the page's own action at the right. Destructive actions (remove, revoke,
delete) go last on the page, centred, as red text, with a grey line saying
what happens.

## Lists

Most of PCP is grouped lists (`@kaperkunde/ui/list`), as in the Mac's
settings:

- `ListSection`: the small grey heading above, an optional link at its
  right ("See all"), a caption under.
- `List`: the rounded panel, hairlines between rows. `as="ul"` with rows
  `as="li"` when the rows are items (servers, secrets, tokens).
- `ListRow`: icon, title, grey line, then what sits at the right. With
  `href` the row is a link and ends in a chevron. Rows are at least 56px
  tall.
- `SwitchRow` (`@kaperkunde/ui/switch`): a label and a switch, the
  switch at the right. Use it for anything on/off; the label names the
  switch for assistive technology and tests.
- `RowValue`: a grey value at a row's right ("Never", "2").

Use a `Card` for what is not rows: a form, a block of text, a code sample.

## Controls

- **Buttons** (`@kaperkunde/ui/button`): `default` (teal) for the one
  primary action; `secondary` (filled grey) for the rest;
  `ghost` (teal text) for an action inside a row; `plain` (grey text) for a
  quiet one; `destructive` (red text). Sizes: `default` 36px, `sm` 32px for
  inside rows, `lg` 44px for the decision buttons on a request.
- **Switch** for on/off. A checkbox only where it reads as a list of
  choices (servers a token reaches) or as "also for all tokens".
- **SegmentedControl** (`@kaperkunde/ui/segmented-control`) for two to
  four exclusive choices that fit on a line: a tool's level (Allow / Ask /
  Block, tinted with `tone`), a filter, a sign-in kind. Over four, a
  `Select`.
- **Fields**: `Field` puts the label above and a grey hint under. Inputs
  are 40px, on the darker field colour.
- **Disclosure** (`@kaperkunde/ui/disclosure`) for "Advanced": a row
  with the title and a grey line naming what is inside, so the owner knows
  whether to open it. Native `<details>`: forms inside still submit.
- **Dialog** (`@kaperkunde/ui/dialog`) for a short task that should not
  lose the page behind it: connecting an assistant. The primary button is
  last, at the right.
- **Menu** (`@kaperkunde/ui/menu`) for a button's list of choices: the
  bell, Add on Servers.
- **IconTile** (`components/ui/icon-tile.tsx`): a server's kind picks its
  tint and symbol (MCP blue, API orange, mail purple, calendar red, browser
  teal, SSH grey, wrapper green), so kinds tell apart in a list at a glance.
- **Badge**: a short state beside a name ("Read-only", "Changes data").
  `solid-warning` only for what needs the owner now ("Sign in again").
  `CountBadge` for counts waiting; `StatusDot` before a status line.

## What goes where

| Shown on the page                                           | Folded (Disclosure) or one page down                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A server's description, sign-in state, on/off, public-only  | Its address, headers, sign-in app (OAuth client)                                         |
| Its tools                                                   | Each tool's description in the owner's words; its groups by argument (Groups, #232)      |
| An endpoint's read-only and public-only switches            | Schema source, base URL, sign-in kind, JSON Patch edits                                  |
| What it reaches and the skills it sees; memories, web, code | Expiry, its instructions, every tool's level, web methods and sites, what it may propose |
| A phone's token: whether it gets your voice keys, its tools | Name, expiry, every tool's level (an assistant's options are not shown at all)           |
| Connecting an assistant: which app, name, reach             | More options: expiry, memories, web pages and search, code, files, endpoints, wrappers   |
| Settings: address, updates, sign-in, backup                 | Network (public address, outside access, pcp.gg, DNS, HTTPS), upkeep                     |
| A request: what will happen, in plain words                 | "Show exactly what will be sent": the raw arguments                                      |

A tool's groups are edited under that tool on its server's page; a group's
level sits with every tool's level on a token's page, as a row under its tool.

Anything an assistant proposes (a server, an endpoint change, a wrapper, a
shared memory, a skill, a tool's groups) is never folded on the page that asks the owner:
they read it whole before they agree. A skill's request shows what changes
line by line, then the whole skill and every file.

## Patterns built on these

Reuse these before writing a new one; each settles a question once.

- **Asking the owner** (`components/permission-actions.tsx`): the
  decision buttons of a request, the main yes last at the right (on top on
  a phone), at most three in the row; a smaller choice ("Allow for" and its
  time) at the left under them, rarer answers (Block, Discard) as quiet
  text at the right; then "Nothing runs until you answer". What the
  request carries is `PermissionLines`, and `ShownInFull` when the lines
  cut it short. What the assistant said it is for is `PermissionWhy`, over
  them and never among them: a quote, said to be the assistant's words. The
  token page's waiting requests use the same pieces.
- **Answering in turn** (`components/answer-queue.tsx`): every answer
  (a request's decision, saved levels, a repository's change) goes through
  `useAnswer`. The count in the bell and on Home drops as it is sent and
  comes back, with the error, if it fails. Once it is in, the owner is
  taken to the oldest thing still waiting, with what came of their answer
  above it (`AnsweredBefore`), or told on the page they answered that
  nothing else is waiting (`AllClearAfter`). A page that lists its own
  requests (a token's) keeps the owner there; a request whose page still
  needs them (a server to connect) stays put. The page never waits for a
  long run: they can go anywhere while an answer is on its way and are left
  there, and one that still runs says so, with a link to its page, which
  shows how it ended. It only opens the next page:
  nothing is answered for the owner.
- **Answering where the thing is** (`components/browser-tabs.tsx`): a
  request about something with a page of its own (a hand-over, about a
  browser tab) is answered there, with the request's words and decision
  buttons on the item itself, amber, and the item first in its list. The
  queue (`queueHref`) leads to it, the request's own page sends you on to
  it while it waits, and `AnsweredBefore alone` at the top of the page says
  what came of the answer. Once answered, the request's page shows the
  outcome as for any request.
- **A slow part of a page** (`components/browser-manager.tsx`): what the rest
  of a page does not need (saving the browser's sign-ins) never holds it. Its
  own row says it is under way and shows what came of it by itself, or that
  it failed, with Try again.
- **A server's form** (`components/server-form-parts.tsx`): the frame,
  sections, name and short name, a choice field (segmented or select),
  switch groups, More options and the footer, shared by the MCP server,
  endpoint, mail, calendar, SSH and wrapper forms. On an add page it is a card with
  More options; under a server's Advanced it is drawn flat, every setting
  in view.
- **A setting that opens in place** (`components/settings-item.tsx`): a
  Settings row whose form unfolds under it, with a grey line saying its
  state now. A row that needs the owner (an update, an HTTPS problem)
  opens by itself.
- **A token's settings** (`components/token-settings-form.tsx`,
  `components/token-options.tsx`): one table of the options' words, and a
  form that sends the settings it does not show as they are, so each
  section saves alone. A new expiry for an expired token asks for the
  password first, as making one does.
- **A group of assistants** (`components/token-groups.tsx`,
  `components/token-group-scope.tsx`): a group's page is a token's page with
  the same controls, its members first. On the page of an assistant in one,
  each level says where it comes from ("from its group", or "Its own" with
  what the group has), with Use the group's and Share with the group beside
  its own; a level from anywhere else says nothing. A site that goes by
  method has no level to share, so only the first.
- **Your phone** (`components/voice-device-fields.tsx`,
  `components/device-card.tsx`): a phone's sign-in has "This is your phone"
  where an assistant's has More options, one sentence and one box, never
  folded: what is handed over is read before it is allowed. Its token's page
  starts with the same switch; turning it on opens the password under it,
  turning it off is at once and says what it cannot take back. The phone's
  server page shows the phone, whether it is in a call, and the state of
  each part as the phone set it, which PCP shows and never changes. A page
  of a phone leaves out what is an assistant's rather than greying it.
- **Adding** (`components/server-add-menu.tsx`, `assistant-connect.tsx`,
  `secret-add-dialog.tsx`, `memory-add-dialog.tsx`): one primary button
  per list, opening a menu of kinds or a sheet; never a form always open at
  the top of a list.
- **Choosing one of a few** (`components/assistant-choice.tsx`): large
  choice cards with a radio, for a decision that shapes the next step
  (which app, what it reaches).

## Defaults

Opinionated, and each one the safe side:

- A new API endpoint added by the owner is read-only until they turn that
  off (the add form says so).
- A new assistant reaches all servers, but every tool asks first; memories,
  web pages, running code and proposing are off until turned on.
- A server an assistant proposes reaches public addresses only. One at a
  private address offers "Allow private addresses" on its request, off;
  the "Public addresses only" switch stays on the server's page, where a
  refusal's link (`#public-only`) leads.
- Advanced and More options start folded, except where something in them
  needs the owner now.

## Look

Dark only: PCP is a control panel kept open beside other windows. The
values live in `@kaperkunde/ui/themes/pcp.css`, which `app/globals.css`
imports; use the Tailwind names, not hex values.

| Token                          | Use                                         |
| ------------------------------ | ------------------------------------------- |
| `background` #0f1217           | The page                                    |
| `sidebar` #14181e              | The sidebar                                 |
| `card` #181c23                 | Lists and cards                             |
| `field` #11151b                | Inputs, code, values to copy                |
| `secondary` #262c37            | Grey buttons, the chosen sidebar item       |
| `muted` #232933                | Segmented controls, quiet badges            |
| `foreground` #e8eaee           | Text                                        |
| `muted-foreground` #9aa3b2     | Grey lines, captions (5:1 or more on cards) |
| `primary` #5ed3c3              | The primary button, links, "on"             |
| `warning` #f5b544              | What needs the owner now                    |
| `destructive` #ff8a8a          | Errors, destructive actions                 |
| `separator`                    | Hairlines between rows                      |
| `tile-*` / `tile-*-foreground` | A server kind's icon tile                   |

- **Type:** the system's own (`-apple-system`, SF Pro on a Mac), so nothing
  is downloaded. Titles 28–30px bold; section headings 13px semibold grey,
  or 17px semibold for Home's sections; row titles 15px; body 14px; grey
  lines 12–13px. Code and addresses in the system monospace.
- **Shape:** cards and lists 12px corners, controls 9px, sheets 18px.
- **Icons:** lucide, 1.8 stroke, 16–18px; decorative ones are
  `aria-hidden`, and icon-only buttons have an `aria-label`.
- **Colour is never the only signal:** a status has a word, a level has a
  label, and amber and red differ in lightness from teal.

## Accessibility

- Real controls: `<button>`, `<a href>`, `<input>` with a `<label>`. A
  switch is a checkbox with `role="switch"`; a segmented control is radio
  buttons in a `<fieldset>` with a `<legend>`.
- Targets are 36px or more (44px on a phone's decision buttons); rows 56px.
- Every page works at 390px wide: rows wrap their right-hand controls under
  the title, grids fall to one column, wide tables scroll inside their box.
  A box that scrolls and holds `sr-only` text is `relative`: that text is
  positioned absolutely, and against the page it stretches the page by
  everything the box hides.
- Focus shows as a teal ring; nothing removes it without a replacement.

## Tests and the design

E2E specs find things by role and label, so the label a component shows is
part of its contract: a `SwitchRow`'s label, a `SegmentedControl`'s legend,
a button's text. Change one and the specs that use it change with it, in
the same commit. Shared selectors live in `e2e/lib/ui.ts` and
`e2e/lib/auth.ts`.

A folded row is opened before what is in it is used (`openSettingsRow`,
`showServerSettings`, `openMoreOptions`); a segment is chosen by checking
its radio (`chooseSegment`, `chooseLevel`), never by clicking its label,
which the radio lies over.
