/**
 * The search providers PCP can use for web_search, as the owner's page and
 * web_search's schema know them. Their adapters (the request for a search,
 * without the key, and the results read from the answer, bounded and with
 * http(s) addresses only) are @kaperkunde/mcp/web's, which request.ts and
 * upstream.ts call.
 *
 * Client components import this file, so it imports nothing but types:
 * @kaperkunde/mcp/web at runtime would pull Node modules into the browser.
 * The two lists are therefore written here too, and providers.test.ts holds
 * them to the package's.
 *
 * Which of them is still true of the provider's API is the owner's to find
 * out on Settings → Web search, which tries one search before it saves.
 */

export type { Freshness, SearchParams, SearchResult } from "@kaperkunde/mcp/web"

export const WEB_SEARCH_PROVIDERS = [
  "brave",
  "tavily",
  "exa",
  "serper",
  "searxng",
] as const

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number]

export function isWebSearchProvider(
  value: unknown,
): value is WebSearchProvider {
  return (WEB_SEARCH_PROVIDERS as readonly unknown[]).includes(value)
}

export const FRESHNESS = ["day", "week", "month", "year"] as const

/** What a provider is, for the owner's page and the request. */
export type ProviderInfo = {
  id: WebSearchProvider
  title: string
  /** One line: what it is and what it costs, for the settings card. */
  about: string
  /** Where the owner makes a key; null for one they run themselves. */
  keyAt: string | null
  /** The key is optional (a self-hosted search). */
  keyOptional: boolean
  /** The owner types the address (a self-hosted search). */
  ownAddress: boolean
  /** The provider's own public address; null when the owner types it. */
  host: string | null
  regions: boolean
  languages: boolean
  freshness: boolean
}

export const PROVIDER_INFO: Record<WebSearchProvider, ProviderInfo> = {
  brave: {
    id: "brave",
    title: "Brave Search API",
    about:
      "Brave's own web index, results as JSON, built for apps and agents. Pay as you go (about $5 per 1,000 searches, with a small monthly credit); needs a card on file.",
    keyAt: "api-dashboard.search.brave.com",
    keyOptional: false,
    ownAddress: false,
    host: "api.search.brave.com",
    regions: true,
    languages: true,
    freshness: true,
  },
  tavily: {
    id: "tavily",
    title: "Tavily",
    about:
      "A search API made for AI agents: ranked results with a relevant excerpt each. A free monthly allowance, then pay as you go.",
    keyAt: "tavily.com",
    keyOptional: false,
    ownAddress: false,
    host: "api.tavily.com",
    regions: false,
    languages: false,
    freshness: true,
  },
  exa: {
    id: "exa",
    title: "Exa",
    about:
      "A search engine for AI that matches meaning as well as words, with highlights from each page. Pay as you go, with starting credit.",
    keyAt: "exa.ai",
    keyOptional: false,
    ownAddress: false,
    host: "api.exa.ai",
    regions: true,
    languages: false,
    freshness: true,
  },
  serper: {
    id: "serper",
    title: "Serper",
    about:
      "Google's results as JSON through Serper's API. Cheap per search; a free starting allowance, then prepaid credits.",
    keyAt: "serper.dev",
    keyOptional: false,
    ownAddress: false,
    host: "google.serper.dev",
    regions: true,
    languages: true,
    freshness: true,
  },
  searxng: {
    id: "searxng",
    title: "SearXNG (your own)",
    about:
      "A search server you run yourself, which asks other engines for you and keeps no account. Free, and nothing leaves your network but its own requests. It must answer JSON (format=json is switched on in its settings).",
    keyAt: null,
    keyOptional: true,
    ownAddress: true,
    host: null,
    regions: false,
    languages: true,
    freshness: true,
  },
}
