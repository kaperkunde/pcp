import { parse as parseHost } from "tldts"

import { cleanText } from "../agent/text"
import {
  findPersonalData,
  type OwnerFacts,
  type PersonalKind,
} from "../repos/personal-data"
import { looksLikeCredential } from "../value-masks"

/**
 * Takes out of a report's text what must not leave the owner's PCP: any
 * address, host, email address or IP, what looks like a secret or token, an
 * id, a phone number, the owner's name, and any value handed in (a call's
 * arguments). Stricter than the check before a push to a repository
 * (repos/personal-data.ts, which it builds on), as a report never needs an
 * address. Each is replaced by a word in brackets, so the owner sees what
 * went. A heuristic: the owner reads the text before it goes. Pure.
 */

const WORDS: Record<PersonalKind, string> = {
  token: "[secret]",
  email: "[email address]",
  host: "[address]",
  ip: "[address]",
  id: "[id]",
  phone: "[phone number]",
  home_path: "[path]",
  name: "[name]",
}

const URL_LIKE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s<>"'`]+/gi
const EMAIL_LIKE = /[^\s@<>"'`()[\]]+@[^\s@<>"'`()[\]]+\.[a-z]{2,}/gi
/** "password: x", "Authorization: Bearer x", "api_key=x". */
const NAMED_SECRET =
  /\b(pass(?:word|wd|phrase)|secret|token|api[-_ ]?key|authorization|cookie)(["']?\s*[:=]\s*["']?)((?:bearer|basic|token)\s+)?[^\s"',;]{4,}/gi
const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9+/_=.~-]{12,}/gi
const IPV4 = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g
const HOST_LIKE =
  /(?<![\w@/.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](?::\d+)?(?![\w-])/gi
const LONG_WORD = /(?<![\w+=-])[A-Za-z0-9_+=-]{20,}(?![\w+=-])/g

const PRIVATE_HOST = /\.(?:local|lan|home|internal|corp|intranet|arpa)$/i

/** Last labels that are file names far more often than domains. */
const FILE_ENDINGS = new Set(["md", "sh", "py", "rs", "pl", "zip", "mov"])

function isHost(text: string): boolean {
  const host = text.replace(/:\d+$/, "").toLowerCase()
  const labels = host.split(".")

  if (PRIVATE_HOST.test(host)) {
    return true
  }

  if (
    labels.length === 2 &&
    // pcp.call, pcp.tools: a program's own calls.
    (FILE_ENDINGS.has(labels[1]!) || labels[0] === "pcp")
  ) {
    return false
  }

  return parseHost(host).isIcann === true
}

export function scrubReport(
  input: string,
  {
    facts,
    values = [],
    max,
  }: { facts: OwnerFacts; values?: readonly string[]; max: number },
): { text: string; removed: number } {
  let removed = 0
  const put = (word: string) => () => {
    removed++
    return word
  }
  let text = cleanText(input.replace(/\r\n?/g, "\n"), max)

  // The longest first, so one inside another leaves nothing behind.
  for (const value of [...new Set(values)]
    .filter((each) => each.trim().length >= 4)
    .sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(value, put("[value]"))
  }

  text = text
    .replace(URL_LIKE, put("[address]"))
    .replace(NAMED_SECRET, (_all, name: string, sign: string) => {
      removed++
      return `${name}${sign}[secret]`
    })
    .replace(BEARER, put("[secret]"))
    .replace(EMAIL_LIKE, put("[email address]"))

  const lines = text.split("\n")
  const found = findPersonalData({ text }, facts)
    .flatMap((hit) =>
      hit.locations.map(({ line, column }) => ({
        line: line - 1,
        start: column - 1,
        end: column - 1 + hit.match.length,
        word: WORDS[hit.kind],
      })),
    )
    // From the end of each line, so earlier places stay where they are.
    .sort((a, b) => b.start - a.start)

  for (const { line, start, end, word } of found) {
    const now = lines[line]!
    lines[line] = `${now.slice(0, start)}${word}${now.slice(end)}`
    removed++
  }

  text = lines
    .join("\n")
    .replace(IPV4, put("[address]"))
    .replace(HOST_LIKE, (host) => {
      if (!isHost(host)) return host
      removed++
      return "[address]"
    })
    .replace(LONG_WORD, (word) => {
      if (
        !/\d/.test(word) ||
        !/[A-Za-z]/.test(word) ||
        !looksLikeCredential(word)
      ) {
        return word
      }
      removed++
      return "[secret]"
    })

  return { text: cleanText(text, max), removed }
}

/** Every text in a call's arguments, to keep out of a report. */
export function textsIn(value: unknown, depth = 0): string[] {
  if (typeof value === "string") {
    return [value, ...value.split("\n").map((line) => line.trim())]
  }

  if (depth > 20 || value === null || typeof value !== "object") {
    return []
  }

  return Object.values(value).flatMap((each) => textsIn(each, depth + 1))
}
