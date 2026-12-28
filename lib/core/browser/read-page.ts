import { htmlToMarkdown } from "@kaperkunde/mcp/web"

/**
 * read_page's text: the live page's HTML as Markdown, as web_fetch makes
 * it (htmlToMarkdown), less what the page does not show. That is what its
 * HTML says is hidden (the hidden attribute, aria-hidden="true", an inline
 * display: none or visibility: hidden, a dialog that is not open), and
 * blocks of code that are data, not words: a <code> or <pre> whose text
 * is JSON. A site's app (LinkedIn's messages, for one) carries its state
 * that way, hidden, and it was nearly all of what the page's HTML held.
 * Hidden by a stylesheet's rule cannot be told from the HTML, and stays.
 * web_fetch is unchanged: it reads what a site sends, not a page shown.
 */

/** A code block this long whose text is JSON is data, not something shown. */
export const MIN_JSON_BLOCK_CHARS = 200

export type LeftOut = {
  /** Elements the page's HTML marks as hidden. */
  hidden: number
  /** Code blocks that are JSON, and their characters. */
  json: number
  jsonChars: number
}

const HIDDEN_STYLE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i

function isHidden(element: Element): boolean {
  if (element.hasAttribute("hidden")) {
    return true
  }

  if (element.getAttribute("aria-hidden")?.trim().toLowerCase() === "true") {
    return true
  }

  if (element.localName === "dialog" && !element.hasAttribute("open")) {
    return true
  }

  return HIDDEN_STYLE.test(element.getAttribute("style") ?? "")
}

/** Whether a text is a JSON object or list (not "[1]" or a quoted word). */
export function isJsonData(text: string): boolean {
  const trimmed = text.trim()

  if (
    trimmed.length < MIN_JSON_BLOCK_CHARS ||
    !/^[[{]/.test(trimmed) ||
    !/[\]}]$/.test(trimmed)
  ) {
    return false
  }

  try {
    const value: unknown = JSON.parse(trimmed)
    return typeof value === "object" && value !== null
  } catch {
    return false
  }
}

/** An element's text without what is hidden inside it. */
function shownText(element: Element): string {
  const parts: string[] = []

  // Never deep enough to matter: htmlToMarkdown reads a page only so deep.
  const read = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        parts.push(child.nodeValue ?? "")
      } else if (child.nodeType === 1 && !isHidden(child as Element)) {
        read(child)
      }
    }
  }

  read(element)

  return parts.join("")
}

/** A page's HTML (or an element's), as read_page gives it. */
export function readableMarkdown(
  html: string,
  baseUrl: string,
): { title: string | null; markdown: string; left: LeftOut } {
  const left: LeftOut = { hidden: 0, json: 0, jsonChars: 0 }
  // The last block's text that was words: a block that only wraps another has
  // the same text, and parsing it again at every level takes seconds.
  let words: string | null = null
  const { title, markdown } = htmlToMarkdown(html, baseUrl, {
    // Asked of each element in turn, and never inside one it took out.
    drop: (element, { cut }) => {
      if (isHidden(element)) {
        left.hidden += 1
        return true
      }

      if (element.localName !== "pre" && element.localName !== "code") {
        return false
      }

      const text = shownText(element)

      if (text === words && !cut) return false

      // A page read only in part can end inside a block of data: half of a
      // JSON text does not parse, and is no more words than the whole.
      if (!isJsonData(text) && !(cut && /^\s*[[{]/.test(text))) {
        words = text
        return false
      }

      left.json += 1
      left.jsonChars += text.trim().length
      return true
    },
  })

  return { title, markdown, left }
}

/**
 * What an answer says it left out, or null for nothing: elements the HTML
 * hides, and blocks of JSON data, so an answer with little text says why.
 */
export function leftOutNote(left: LeftOut): string | null {
  const parts = [
    ...(left.hidden > 0
      ? [
          `${left.hidden.toLocaleString("en")} element${left.hidden === 1 ? "" : "s"} the page's HTML marks hidden`,
        ]
      : []),
    ...(left.json > 0
      ? [
          `${left.json} block${left.json === 1 ? "" : "s"} of JSON data the page carries (${left.jsonChars.toLocaleString("en")} characters)`,
        ]
      : []),
  ]

  return parts.length === 0
    ? null
    : `Left out: ${parts.join(", and ")}, which it does not show.`
}
