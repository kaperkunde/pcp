import type { ChatRecord } from "./chat-store"
import { MAX_CHAT_CONTEXT, UNKNOWN_CHAT_CONTEXT } from "./limits"

/**
 * What a model is sent of a plain chat: how it is to talk, the owner's own
 * instructions, and as much of what was said as fits, the newest. Pure.
 */

export type ChatMessage = {
  role: "system" | "user" | "assistant"
  content: string
}

const LANGUAGES = { en: "English", nl: "Dutch" }

function howToTalk(record: ChatRecord): string {
  return [
    "This is a spoken conversation: your words are read aloud as you write them, and theirs are recognised from speech, so a word may be wrong.",
    "Use plain, short sentences, as you would say them. No markdown, lists, headings, tables or emoji, and code or a link only when they ask for it. Keep it brief unless they want more.",
    `Speak ${LANGUAGES[record.lang]}, unless they speak or ask for another language.`,
    "You have no tools: you cannot look anything up, do anything or remember other conversations. Say so if it is asked.",
    ...(record.firstLine
      ? [
          "The app has already said a few words, such as that you are thinking, so begin with the answer itself.",
        ]
      : []),
  ].join(" ")
}

/**
 * A safe guess of how many tokens a text is, since each model counts its own
 * way: three letters to one, and one for each character of another script.
 */
export function tokensOf(text: string): number {
  const other = text.match(/[^\u0000-\u024F\u2000-\u206F]/g)?.length ?? 0
  return Math.ceil((text.length - other) / 3) + other
}

/** What the messages may be, with a third of the context left for the answer. */
export const budgetFor = (context: number | null): number =>
  Math.floor(
    (Math.min(context ?? UNKNOWN_CHAT_CONTEXT, MAX_CHAT_CONTEXT) * 2) / 3,
  )

/** What the owner heard of an answer, and was shown with it. */
function heard(
  says: Extract<ChatRecord["entries"][number], { by: "model" }>["says"],
) {
  let cut = false
  const parts = says.flatMap(({ text, heard: count, shown }) => {
    const chars = [...text]
    const part = chars
      .slice(0, count ?? chars.length)
      .join("")
      .trim()
    if (count !== null && count < chars.length) cut = true
    return [part, ...(shown ? [`\n${shown}\n`] : [])].filter(Boolean)
  })

  return parts.length > 0 ? parts.join(" ") + (cut ? "…" : "") : ""
}

/**
 * The messages for the next answer. The oldest are left out where not all
 * fits in `budget`, never the instructions nor the newest turn. The roles
 * take turns and a user begins, since some models refuse anything else.
 */
export function chatMessages(
  record: ChatRecord,
  budget: number,
): ChatMessage[] {
  const system = [howToTalk(record), record.prompt].filter(Boolean).join("\n\n")
  let left = budget - tokensOf(system)
  const messages: ChatMessage[] = []

  for (const entry of [...record.entries].reverse()) {
    const message: ChatMessage =
      entry.by === "owner"
        ? { role: "user", content: entry.text }
        : { role: "assistant", content: heard(entry.says) }
    if (!message.content) continue
    // A little for what goes around each one.
    left -= tokensOf(message.content) + 8
    if (left < 0 && messages.length > 0) break

    const next = messages[0]
    if (next?.role === message.role) {
      next.content = `${message.content}\n${next.content}`
    } else {
      messages.unshift(message)
    }
  }

  while (messages[0]?.role === "assistant") messages.shift()

  return [{ role: "system", content: system }, ...messages]
}
