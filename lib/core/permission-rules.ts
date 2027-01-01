import {
  PERMISSION_DECISIONS,
  type PermissionDecision,
  type PermissionKind,
} from "./constants"
import { keyedHash } from "./crypto"
import { invalid } from "./errors"

/**
 * The decisions behind asking the owner before an assistant's call runs
 * (lib/core/permissions.ts), kept free of the database and the network so
 * they can be tested on their own.
 */

/**
 * How long a request stays answerable. Generous on purpose: people leave an
 * assistant working in the background and answer when they look.
 */
export const PERMISSION_TTL_MS = 24 * 60 * 60_000

/** Rows this long past their expiry are deleted at boot. */
export const PERMISSION_KEEP_MS = 7 * 24 * 60 * 60_000

/**
 * How long after a call the owner allowed once has run the same token's
 * identical call is answered with that run's answer instead of asking
 * again: an assistant that runs its program again after the owner allowed
 * one call gets what that call did, and the call is not made twice. Once.
 */
export const REUSE_EXECUTED_MS = 15 * 60_000

/**
 * How long that identical call waits for a run the owner just allowed that
 * is still going, rather than asking them again.
 */
export const RUNNING_CALL_WAIT_MS = 20_000

/**
 * The most other waiting requests one answer that leaves a standing rule
 * settles (#211); the rest it covers stay waiting, and the owner is told.
 */
export const MAX_SETTLED_WITH = 20

/**
 * The most waiting requests of the token that answer reads to find the
 * ones it covers, oldest first.
 */
export const MAX_SETTLE_CANDIDATES = 500

/**
 * The most characters of JSON kept on the row for a program's identical
 * call (the value answers.ts answerValue hands it, files and long texts as
 * handles). A longer one is not kept, and the stored text answers instead.
 */
export const REUSE_VALUE_MAX_CHARS = 200_000

/**
 * How far back the owner's answers are told to the token that asked:
 * check_permission with no id lists those answered this long ago at most,
 * and a new session's first answer names those it has not heard of
 * (clients/sessions.ts), so a conversation started after the owner
 * answered still learns of it.
 */
export const ANSWERED_WINDOW_MS = 60 * 60_000

/** The most answered requests check_permission with no id lists. */
export const MAX_ANSWERED_LISTED = 20

/**
 * The most answered requests one answer's note names in full; the rest are
 * counted, for check_permission with no id to list.
 */
export const MAX_ANSWERED_NOTED = 5

/**
 * The most answered requests one look reads the ids of, newest first: a
 * bound on the look, far above what a token asks in an hour.
 */
export const MAX_ANSWERED_SEEN = 200

/** The statuses of a request the owner answered (decidedAt is when). */
export const ANSWERED_STATUSES = [
  "running",
  "executed",
  "failed",
  "declined",
] as const

/** What an identical call answered from an earlier run says first. */
export function reusedNote(ranAt: Date, now = new Date()): string {
  const minutes = Math.max(
    0,
    Math.round((now.getTime() - ranAt.getTime()) / 60_000),
  )
  const ago = minutes === 0 ? "less than a minute ago" : `${minutes} min ago`

  return `The owner allowed this call once and it already ran ${ago}; this is that run's answer (it was not run again).`
}

/**
 * `withdrawn`: the assistant that asked took it back (withdraw_request).
 * `closed`: what it was about went away first (a hand-over's tab).
 */
export type PermissionStatus =
  | "pending"
  | "running"
  | "executed"
  | "failed"
  | "declined"
  | "withdrawn"
  | "closed"

/** JSON with sorted keys and no undefined values, so equal args hash equal. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null"
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`
}

/** Marks a request hash keyed under the vault key (`requestHash`). */
export const REQUEST_HASH_PREFIX = "h1:"

const REQUEST_HASH_LABEL = "pcp permission request v1"

/**
 * What makes two requests the same one: the kind, what it targets (the
 * server and tool for a call, the address for a new server) and the
 * arguments. An HMAC under a key derived from the vault key, so the stored
 * column (and a backup's copy) cannot confirm a guess at the arguments
 * without it. Rows from before carry a plain SHA-256 without the `h1:`
 * prefix and match nothing; they end within PERMISSION_TTL_MS anyway.
 */
export function requestHash(
  dek: Buffer,
  kind: PermissionKind,
  target: string,
  args: unknown,
): string {
  return `${REQUEST_HASH_PREFIX}${keyedHash(
    dek,
    REQUEST_HASH_LABEL,
    `${kind}\n${target}\n${canonicalJson(args)}`,
  )}`
}

/**
 * A result's text, cut to what is worth keeping on the row. `notes` (where
 * the whole answer was kept) survive the cut, so the assistant that asks
 * how it went can still read the rest.
 */
export function storedResultText(
  texts: string[],
  max = 20_000,
  notes: string[] = [],
): string {
  const joined = texts.join("\n")

  if (joined.length <= max) {
    return joined
  }

  const kept = joined.slice(0, max)
  const lost = notes.filter((note) => !kept.includes(note))

  return [`${kept}\n… (truncated)`, ...lost].join("\n")
}

/** Whether a pending request can still be answered. */
export function isOpen(
  row: { status: string; expiresAt: Date },
  now = new Date(),
): boolean {
  return row.status === "pending" && row.expiresAt.getTime() > now.getTime()
}

/**
 * Whether the token that made a request may still be used. A dead token's
 * request can stay open but waits for nobody: no answer to it runs
 * anything (owner-queue.ts `waitingRequestsWhere` is the same as a query).
 */
export function tokenIsLive(
  token: { revokedAt: Date | null; expiresAt: Date | null },
  now = new Date(),
): boolean {
  return (
    token.revokedAt === null &&
    (token.expiresAt === null || token.expiresAt.getTime() > now.getTime())
  )
}

/**
 * Characters a person does not see on screen, as `hiddenCharacter` in
 * memories.ts counts them (its tests hold this to that): controls, format
 * characters (zero-width, direction overrides, tag characters), private-use
 * and lone surrogates, and every code point Unicode says draws nothing
 * (Default_Ignorable: blank fillers, the variation selectors that can carry
 * hidden bytes). The emoji presentation selectors stay as they are (see
 * `PRESENT`).
 */
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu

/**
 * U+FE0E and U+FE0F only pick how the emoji before them is drawn, so a
 * value's emoji reads as an emoji. Text a person reads before another
 * assistant does has lost them before it is shown (`withoutPresentation`).
 */
const PRESENT = new Set(["\uFE0E", "\uFE0F"])

const WRITTEN: Record<string, string> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
}

/**
 * Text as the owner reads it before they allow something: every character
 * that does not show on screen written out (`\u202E`), so nothing in it can
 * turn it around or hide in it. Newlines and tabs stay, unless `oneLine`,
 * where a value's newline could pass for a line of the page's own.
 */
export function visible(text: string, { oneLine = false } = {}): string {
  return text.replace(UNSEEN, (char) => {
    if (PRESENT.has(char) || (!oneLine && (char === "\n" || char === "\t"))) {
      return char
    }

    if (WRITTEN[char]) {
      return WRITTEN[char]
    }

    const code = char.codePointAt(0)!.toString(16).toUpperCase()

    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`
  })
}

/**
 * A part of a request shown whole, under the lines: what the owner allows
 * when the lines had to cut it short or write out what is in it.
 */
export type ShownText = { label: string; text: string }

function argEntries(args: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(args).filter(([, value]) => value !== undefined)
}

function argText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

/**
 * One line per top-level argument, for the owner to read. A long value is
 * cut, saying how long it is; `argsInFull` has the rest.
 */
export function previewArgs(
  args: Record<string, unknown>,
  max = 800,
): string[] {
  const entries = argEntries(args)

  if (entries.length === 0) {
    return ["(no arguments)"]
  }

  return entries.map(([key, value]) => {
    const name = visible(key, { oneLine: true })
    const text = argText(value)

    if (text.length > max) {
      return `${name} (the first ${(max - 1).toLocaleString("en")} of ${text.length.toLocaleString("en")} characters): ${visible(text.slice(0, max - 1), { oneLine: true })}…`
    }

    return `${name}: ${visible(text, { oneLine: true })}`
  })
}

/**
 * The arguments whole, one part each (text as text, with its newlines;
 * anything else as indented JSON), when `previewArgs` cut a value or wrote
 * something in one out, or when `extra` (what a tool adds about its own
 * arguments) has something to show, or `always`. Null when the lines say
 * it all.
 */
export function argsInFull(
  args: Record<string, unknown>,
  extra: ShownText[] = [],
  { max = 800, always = false }: { max?: number; always?: boolean } = {},
): ShownText[] | null {
  const entries = argEntries(args)
  const whole = entries.every(([key, value]) => {
    const text = argText(value)

    return (
      text.length <= max &&
      visible(text, { oneLine: true }) === text &&
      visible(key, { oneLine: true }) === key
    )
  })

  if (whole && extra.length === 0 && !always) {
    return null
  }

  return [
    ...entries.map(([key, value]) => ({
      label: visible(key, { oneLine: true }),
      text: visible(
        typeof value === "string" ? value : JSON.stringify(value, null, 2),
      ),
    })),
    ...extra,
  ]
}

/** The summary as plain text, for a tool result. */
export function summaryText(summary: {
  title: string
  lines: string[]
  warning?: string | null
}): string {
  return [
    summary.title,
    ...summary.lines.map((line) => `- ${line}`),
    ...(summary.warning ? [summary.warning] : []),
  ].join("\n")
}

const DECISION_LABELS: Record<PermissionKind, Record<string, string>> = {
  call: {
    allow_once: "Allow once",
    allow_for: "Allow for",
    always: "Always allow",
    block: "Block",
    decline: "Not now",
  },
  register: {
    allow_once: "Add server",
    decline: "Not now",
  },
  // Not now keeps it for the assistant that asked: a memory of its own needs
  // nobody's say. Discard is the answer to text the owner does not want kept.
  memory_share: {
    allow_once: "Share it",
    decline: "Keep it for this assistant only",
    discard: "Discard it",
  },
  memory_change: {
    allow_once: "Allow the change",
    decline: "Not now",
  },
  // A skill added, changed, renamed or deleted, as the owner saw it whole.
  skill_change: {
    allow_once: "Allow the change",
    decline: "Not now",
  },
  // Saved with the levels the owner chose on the page (applyAccessRequest),
  // never by a decision: the only one is no.
  access: {
    decline: "Not now",
  },
  endpoint_change: {
    allow_once: "Make the change",
    decline: "Not now",
  },
  // A wrapper made, changed or deleted, as the owner saw it on the page.
  wrapper_change: {
    allow_once: "Make the change",
    decline: "Not now",
  },
  // A linked repository's change, as an assistant merged or reviewed it.
  repo_change: {
    allow_once: "Apply the change",
    decline: "Not now",
  },
  // An item of the vault an assistant proposed to push: confirmed on the
  // push's review (confirmProposedShare), never by a decision here.
  repo_share: {
    decline: "Not now",
  },
  // A repository linked, unlinked or synced; the page's button says which.
  repo_link: {
    allow_once: "Link it",
    decline: "Not now",
  },
  // A service an assistant proposed, launched as the owner saw it whole.
  service_change: {
    allow_once: "Launch it",
    decline: "Not now",
  },
  // The owner's note on a server or a skill, as an assistant proposed it.
  note_change: {
    allow_once: "Save the note",
    decline: "Not now",
  },
  // A site's answer, not the method's: the owner decides where it goes.
  fetch: {
    allow_once: "Allow once",
    allow_for: "Allow this site for",
    always: "Always allow this site",
    block: "Block this site",
    decline: "Not now",
  },
  // The browser opening a site: the same lines as web fetch decide it.
  // Allow once lets that tab open the site's pages while it is open; Allow
  // this site for lets every tab of the token open them, for that long.
  browse: {
    allow_once: "Allow once",
    allow_for: "Allow this site for",
    always: "Always allow this site",
    block: "Block this site",
    decline: "Not now",
  },
  // An exit (lib/core/exits/) asked about with the request it is for:
  // Allow once sends that one; Always and Block set the token's own level
  // for the exit, never for the site.
  exit_use: {
    allow_once: "Allow once",
    always: "Always allow this exit",
    block: "Block this exit",
    decline: "Not now",
  },
  // A tab the assistant handed over: the owner says when they are done.
  browser_handover: {
    allow_once: "Done",
    decline: "Not now",
  },
  // A stored secret typed into a page, per secret, site and token. Always
  // allow also adds the site to the secret's; nothing here lifts a block.
  secret_use: {
    allow_once: "Allow once",
    allow_for: "Allow for 1 hour",
    always: "Always allow",
    decline: "Not now",
  },
  // An assistant's script in a tab (evaluate), shown whole: Run it once runs
  // this one; Allow and Block decide scripts at the site for the token.
  script_use: {
    allow_once: "Run it once",
    always: "Allow scripts at this site",
    block: "Block scripts at this site",
    decline: "Not now",
  },
  // An assistant's pace for one tab outside the bounds you set: it applies
  // to that tab only, while it is open.
  tab_pace: {
    allow_once: "Use this pace in the tab",
    decline: "Not now",
  },
  // A server's limits an assistant proposed, saved as the owner left them.
  limits_change: {
    allow_once: "Save the limits",
    decline: "Not now",
  },
  // A server's sign-in an assistant proposed (#249), made as shown.
  sign_in_change: {
    allow_once: "Change the sign-in",
    decline: "Not now",
  },
  // A server's name, words or On switch, or taking it out, as an assistant
  // proposed it (server-changes.ts), made as shown.
  server_change: {
    allow_once: "Change it",
    decline: "Not now",
  },
  // Settings an assistant proposed (#264), saved as the owner left them:
  // this change alone, never a standing yes.
  settings_change: {
    allow_once: "Save the settings",
    decline: "Not now",
  },
  // A tool's groups an assistant proposed (#232), saved as shown. No level
  // is set by it.
  tool_groups_change: {
    allow_once: "Save the groups",
    decline: "Not now",
  },
  // A group of tokens an assistant proposed to make or change who is in,
  // made as shown: this one alone, never a standing yes.
  token_group_change: {
    allow_once: "Apply to the group",
    decline: "Not now",
  },
  // One of your tokens an assistant proposed to rename or revoke
  // (token-changes.ts); a revoke names its yes on the page.
  token_change: {
    allow_once: "Rename it",
    decline: "Not now",
  },
  // A newer PCP an assistant asked to install (update_pcp): this install
  // only, never a standing yes, whatever the levels.
  pcp_update: {
    allow_once: "Install and restart",
    decline: "Not now",
  },
  // The sites assistants met and you gave no level (met-sites.ts), cleared
  // this once.
  met_sites_clear: {
    allow_once: "Clear the sites",
    decline: "Not now",
  },
  // The owner's phone, whose knocks would answer requests: PCP's own question,
  // never an assistant's. The no is remembered (voice/knock-trust.ts).
  knock_trust: {
    allow_once: "Trust this phone",
    decline: "No",
  },
  // One run of a program whose declaration names calls that ask (#226):
  // that run only, never a level or a standing yes.
  run: {
    allow_once: "Allow this run",
    decline: "Not now",
  },
  // A secret the owner types in for the browser, and how its uses go: the
  // next one only, every one for an hour, or every one.
  secret_request: {
    allow_once: "Save, allow one use",
    allow_for: "Save, allow for 1 hour",
    always: "Save, always allow",
    decline: "Not now",
  },
  // An assistant's change to a secret's sites: the ticked changes, made.
  secret_sites_change: {
    allow_once: "Apply ticked changes",
    decline: "Not now",
  },
  // An assistant's edit, new value, scope change or deletion of one of
  // your secrets (#162): this one, as shown; each action names its yes on
  // the page.
  secret_change: {
    allow_once: "Apply",
    decline: "Not now",
  },
}

/** The answers the owner is offered, in order, with their labels. */
export function decisionsFor(
  kind: PermissionKind,
): Array<{ value: PermissionDecision; label: string }> {
  return PERMISSION_DECISIONS.filter(
    (value) => DECISION_LABELS[kind][value] !== undefined,
  ).map((value) => ({ value, label: DECISION_LABELS[kind][value] }))
}

/**
 * The owner's answer, one of those offered: the kind's, or the ones the
 * request's page offered (`shown`, a view's `decisions`), which may differ.
 */
export function parseDecision(
  kind: PermissionKind,
  value: unknown,
  shown?: ReadonlyArray<{ value: PermissionDecision }>,
): PermissionDecision {
  const offered = (shown ?? decisionsFor(kind)).map(
    (decision) => decision.value,
  )

  if (typeof value === "string" && offered.includes(value as never)) {
    return value as PermissionDecision
  }

  throw invalid(`Answer with one of: ${offered.join(", ")}.`)
}
