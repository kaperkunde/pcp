import { orqOrigin } from "./providers"

/**
 * The gateways a plain chat can go to (Settings → Voice → Chats): any API
 * that answers OpenAI's POST /chat/completions. Pure: no request, no secret,
 * no database. Addresses as the providers' own documentation had them on
 * 1 January 2027.
 */

export const CHAT_KINDS = [
  "orq",
  "featherless",
  "openai_compatible",
  "endpoint",
] as const

export type ChatKind = (typeof CHAT_KINDS)[number]

/** The kinds whose key is a secret picked for it. */
export const KEYED_CHAT_KINDS = [
  "orq",
  "featherless",
  "openai_compatible",
] as const
export type KeyedChatKind = (typeof KEYED_CHAT_KINDS)[number]

export function isKeyedChatKind(kind: string): kind is KeyedChatKind {
  return (KEYED_CHAT_KINDS as readonly string[]).includes(kind)
}

export const CHAT_KIND_INFO: Record<
  ChatKind,
  {
    title: string
    /** A preset's address; null where the owner gives it. */
    baseUrl: string | null
  }
> = {
  orq: { title: "Orq", baseUrl: "https://api.orq.ai/v3/router" },
  featherless: {
    title: "Featherless",
    baseUrl: "https://api.featherless.ai/v1",
  },
  openai_compatible: { title: "OpenAI-compatible", baseUrl: null },
  endpoint: { title: "API endpoint", baseUrl: null },
}

/** The operation's path, from a gateway's base address. */
export const CHAT_PATH = "/chat/completions"

/** Whose list of models an address has: the presets have parameters of their own. */
export function chatListsAs(
  baseUrl: string,
): "orq" | "featherless" | "openai_compatible" {
  if (orqOrigin(baseUrl)) return "orq"
  return URL.canParse(baseUrl) && new URL(baseUrl).host === "api.featherless.ai"
    ? "featherless"
    : "openai_compatible"
}

/** A gateway's id, as the phone names it among the sessions services. */
export const CHAT_GATEWAY_ID = /^cg_[A-Za-z0-9_-]{1,60}$/
/** A chat's id, as the phone names it where it would name a session. */
export const CHAT_ID = /^chat_[A-Za-z0-9_-]{1,100}$/

export const isChatGateway = (id: string | null | undefined): id is string =>
  typeof id === "string" && CHAT_GATEWAY_ID.test(id)
export const isChat = (id: string | null | undefined): id is string =>
  typeof id === "string" && CHAT_ID.test(id)
