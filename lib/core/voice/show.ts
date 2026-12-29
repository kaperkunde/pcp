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
