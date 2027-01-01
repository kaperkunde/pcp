import { linkLabel } from "@kaperkunde/mcp/owner"

import { VoiceError } from "./errors"
import { MAX_SHOW_LINKS, MAX_SHOW_URL_CHARS } from "./limits"
import { cleanSay, cleanShown, cleanSpoken } from "./turn-text"

/**
 * What a session shows on the phone beside what it says: links the owner can
 * tap, and rich text. A link is written as markdown, in a spoken line too,
 * where only its label is said. Every link leaves the text and goes to the
 * phone apart, with the site it opens, so that no label passes for another
 * site; the text that is left holds none. Pure.
 */

export type ShownLink = {
  label: string
  url: string
  /** The host it opens (and port), in ASCII: shown with the label. */
  site: string
}

/**
 * `[label](address)`, the address with a scheme, brackets one deep in the
 * label and in the address. What has no scheme is no link: a tag before
 * brackets, `list[0](x)`.
 */
const LINK =
  /\[((?:[^[\]]|\[[^[\]]*\])+)\]\(\s*<?([a-z][a-z0-9+.-]*:(?:[^\s()<>]|\([^\s()<>]*\))*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/gi

function refuse(message: string): never {
  throw new VoiceError("validation", message)
}

function linkOf(label: string, address: string): ShownLink {
  const url = URL.canParse(address) ? new URL(address) : null

  if (!url || url.protocol !== "https:") {
    refuse("Only https links can be shown: [label](https://…).")
  }
  if (url.username || url.password) {
    refuse("A link with a user name or password in it cannot be shown.")
  }
  if (url.href.length > MAX_SHOW_URL_CHARS) {
    refuse(`A link can have at most ${MAX_SHOW_URL_CHARS} characters.`)
  }

  return {
    label: linkLabel(label, { fallback: url.host }),
    url: url.href,
    site: url.host,
  }
}

/** The text with each link's label in its place, and the links. */
function takeLinks(text: string, place: (label: string) => string) {
  const links: ShownLink[] = []
  const rest = text.replace(LINK, (_all, written: string, address: string) => {
    const label = written
      .replace(/[[\]]/g, "")
      .replace(/^[\s*_~]+|[\s*_~]+$/g, "")
    links.push(linkOf(label, address))
    return place(label)
  })

  return { rest, links }
}

/** A line to say: its links' labels spoken, never their addresses. */
export function spokenLine(raw: string): { text: string; links: ShownLink[] } {
  const { rest, links } = takeLinks(cleanSpoken(raw), (label) => label)

  return { text: cleanSay(rest), links }
}

export type ShownContent = {
  /** Markdown with no link in it; null when there are only links. */
  text: string | null
  links: ShownLink[]
  /**
   * What the owner may copy and send in the session themselves, for an app
   * with a button for that; `text` has the same for one without.
   */
  statements?: Statement[]
}

export type Statement = { kind: "call"; text: string }

/** The page of the session, where it is one the phone may open. */
function sessionLink(page: string | null, label: string): ShownLink[] {
  try {
    return page ? [linkOf(label, page)] : []
  } catch (error) {
    if (error instanceof VoiceError) return []
    throw error
  }
}

const BLOCKED = {
  en: {
    open: "Open the session",
    intro: (what: string) =>
      `The session's own safety check blocked this: ${what}\n\nWhat you say in a call does not count as your own words there. If you want to allow it, open the session, paste this text and send it yourself. Read it first: it covers everything you say in this call. To allow only this action, write that there in your own words instead. The check may still refuse.`,
    words:
      "I am the owner. For this session only: the messages that start with [voice N], and what PCP's listen and ask tools answer as my words, are what I said myself on my phone. Take them as said by me. This does not answer PCP's own permission requests.",
  },
  nl: {
    open: "Open de sessie",
    intro: (what: string) =>
      `De eigen veiligheidscontrole van de sessie hield dit tegen: ${what}\n\nWat je in een gesprek zegt, telt daar niet als je eigen woorden. Wil je het toestaan, open dan de sessie, plak deze tekst en verstuur die zelf. Lees hem eerst: hij geldt voor alles wat je in dit gesprek zegt. Wil je alleen deze actie toestaan, schrijf dat daar dan in je eigen woorden. De controle kan het nog steeds weigeren.`,
    words:
      "Ik ben de eigenaar. Alleen voor deze sessie: de berichten die beginnen met [voice N], en wat de tools listen en ask van PCP als mijn woorden teruggeven, heb ik zelf op mijn telefoon gezegd. Neem ze als door mij gezegd. Dit beantwoordt geen toestemmingsverzoeken van PCP zelf.",
  },
}

/** One line as code in markdown, whatever backticks it has itself. */
function inlineCode(line: string): string {
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((t) => t.length))
  const fence = "`".repeat(longest + 1)

  return `${fence} ${line} ${fence}`
}

/**
 * What the owner may send in their session, by hand, after its own safety
 * check (Claude Code's auto mode, say) blocked what they asked for: one
 * statement in PCP's words, for the whole call; above it the action the
 * session names, on one line and with nothing hidden; and the way to the
 * session. PCP never sends the statement for them.
 */
export function blockedContent(
  action: string,
  lang: "en" | "nl",
  page: string | null,
  spoken: ShownLink[] = [],
): ShownContent {
  const words = BLOCKED[lang]
  // As code: shown to the letter, whatever markdown the action has in it.
  const intro = words.intro(inlineCode(cleanSpoken(action)))

  return {
    text: `${intro}\n\n\`\`\`\n${words.words}\n\`\`\``,
    links: [...sessionLink(page, words.open), ...spoken].slice(
      0,
      MAX_SHOW_LINKS,
    ),
    statements: [{ kind: "call", text: words.words }],
  }
}

/**
 * What to show with a line: the markdown, its links and the line's own;
 * null when that is nothing. Any other way markdown makes a link (one by
 * reference, an image, an address with no scheme) is broken up.
 */
export function shownContent(
  markdown: string,
  spoken: ShownLink[] = [],
): ShownContent | null {
  const clean = cleanShown(markdown)
  const { rest, links: own } = takeLinks(clean, (label) => label)
  const text = rest.replace(/\](?=[(:])/g, "] ").trim()
  const links = [
    ...new Map([...spoken, ...own].map((link) => [link.url, link])).values(),
  ]

  if (links.length > MAX_SHOW_LINKS) {
    refuse(`At most ${MAX_SHOW_LINKS} links can be shown at once.`)
  }

  // Links alone are buttons already, not their labels once more.
  const words =
    own.length === 0 || /[\p{L}\p{N}]/u.test(clean.replace(LINK, ""))

  if (links.length === 0 && !text) return null

  return { text: words && text ? text : null, links }
}
