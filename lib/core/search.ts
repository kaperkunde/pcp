/**
 * Ranking for the gateway's search: tools (searchTools ranks those alone),
 * and beside them the skills and memories a token reads. Pure: takes the
 * rows, returns the best matches. A vault has tens to a few hundred tools
 * and skills, so scoring every row per query is cheaper than keeping an
 * index in step.
 */

import { LOG_NAME_CHARS } from "./log-limits"

export type ToolCandidate = {
  server: string
  serverName: string
  serverDescription: string
  name: string
  title: string | null
  description: string
  /** Its tier (tool-tiers.ts), which search's line names. */
  tier?: "read" | "write" | "destructive"
}

export type ToolMatch = ToolCandidate & { score: number }

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "the",
  "to",
  "of",
  "for",
  "in",
  "on",
  "with",
  "my",
  "me",
  "i",
  "is",
  "how",
  "do",
  "can",
  "get",
])

/** A name's tier: an exact match ranks above everything, a prefix next. */
const EXACT = 1000
const PREFIX = 500

/**
 * How many results a search with a query gives unless it is asked for more:
 * the first few are the ones worth reading, and every further line is read
 * by the model on every search. (A listing with nothing to rank by stays at
 * UNRANKED_LIMIT.)
 */
export const SEARCH_LIMIT = 5

/** How many a search with nothing to rank by lists (a server's tools, a kind). */
export const UNRANKED_LIMIT = 10

/**
 * A result must score at least this share of the best one that is not a
 * name given (a name's score, 500 and up, would put every other result
 * under the line). Under it a match is a word the query happened to share
 * (a server's name, a common verb), not an answer; with an embeddings
 * provider the blend counts the same way, so a meaning well below the
 * nearest goes too. A name the query gives, whole or begun, always stays.
 */
export const SEARCH_CUTOFF = 0.4

/** Words from a query or a name: lower case, split on case and symbols. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1)
}

/**
 * Stems that the rules below would not find: a noun made of a verb
 * ("storage", "deployment"), irregular forms ("kept"), and a word they
 * would cut too short ("embed").
 */
const WORD_FORMS: Readonly<Record<string, string>> = {
  storage: "stor",
  deployment: "deploy",
  deployments: "deploy",
  kept: "keep",
  ran: "run",
  sent: "send",
  embed: "embed",
  embedded: "embed",
}

const VOWEL = /[aeiouy]/

/**
 * A word's stem, enough that "issues" finds "issue", "creating" finds
 * "create", "running" finds "run" and "storage" finds "stored": a plural,
 * then -ing or -ed, then a final e come off, and a doubled last letter left
 * by -ing or -ed is undone. Pure and light: no dictionary but WORD_FORMS.
 */
export function stem(input: string): string {
  const known = WORD_FORMS[input]

  if (known) {
    return known
  }

  let word = input

  if (word.length <= 3) {
    return word
  }

  if (word.endsWith("ies") && word.length > 4) {
    word = `${word.slice(0, -3)}y`
  } else if (
    word.endsWith("s") &&
    !/(ss|us|is)$/.test(word) &&
    word.length > 3
  ) {
    word = word.slice(0, -1)
  }

  const suffix = /(ing|ed)$/.exec(word)?.[1]

  if (suffix) {
    const rest = word.slice(0, -suffix.length)

    if (rest.length >= 3 && VOWEL.test(rest)) {
      word =
        /([^aeiouylsz])\1$/.test(rest) && rest.length > 3
          ? rest.slice(0, -1)
          : rest
    }
  }

  if (word.length > 3 && word.endsWith("e")) {
    word = word.slice(0, -1)
  }

  return word
}

/**
 * Words, by stem, that ask rather than say what is looked for: when no
 * tool has one ("show my servers", where the tool is get_servers), that
 * says nothing about whether what is looked for is there.
 */
const ASKING_WORDS: ReadonlySet<string> = new Set(
  (
    "please show view see look find search check use need want give tell make " +
    "add create new list read write open run start stop set edit update change " +
    "delete remove manage info detail status current available all any some " +
    "every what which where when who this that these those it its be are was " +
    "has have there from by at or not our your"
  )
    .split(" ")
    .map((word) => stem(word)),
)

/**
 * Words that mean the same thing to someone looking for a tool, by stem:
 * a query word finds a tool that says one of the others, scored lower than
 * the word itself. Kept short: each group is a way people phrase a task
 * that tools phrase another way.
 */
const SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["file", "document", "doc"],
  ["container", "service", "docker", "podman"],
  ["launch", "start", "run", "deploy"],
  ["store", "save", "keep"],
  ["email", "mail"],
  ["folder", "directory"],
  ["version", "release"],
]

const SYNONYMS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>()

  for (const group of SYNONYM_GROUPS) {
    const stems = group.map(stem)

    for (const one of stems) {
      map.set(one, [
        ...(map.get(one) ?? []),
        ...stems.filter((other) => other !== one),
      ])
    }
  }

  return map
})()

/** The stems a stemmed word stands for besides itself. */
export function synonymsOf(word: string): readonly string[] {
  return SYNONYMS.get(word) ?? []
}

/**
 * A name as an exact match compares it: lower case, its words (by case or
 * by any of - _ . and spaces) joined by _, a / kept. "check-permission",
 * "Check permission" and "checkPermission" are all check_permission.
 */
export function normalName(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, "_")
    .replace(/_*\/_*/g, "/")
    .replace(/^_+|_+$/g, "")
}

/**
 * What a name may be once an app's prefix for a server's tools is taken
 * off (mcp__PCP_Bazzite__run_code, as Claude's apps name PCP's tools): the
 * text itself first, then what follows each __ after mcp__.
 */
function withoutClientPrefix(text: string): string[] {
  const variants = [text]

  if (/^mcp__/i.test(text)) {
    for (
      let at = text.indexOf("__", 6);
      at >= 0;
      at = text.indexOf("__", at + 1)
    ) {
      const rest = text.slice(at + 2)

      if (rest && !rest.startsWith("_")) {
        variants.push(rest)
      }
    }
  }

  return variants
}

/**
 * A name given with an app's prefix (mcp__<server>__<name>) and the one of
 * `names` it stands for, or null when it has no such prefix or names none.
 */
export function clientPrefixed(
  text: string,
  names: Iterable<string>,
): { prefix: string; name: string } | null {
  const given = text.trim()
  const known = new Map([...names].map((name) => [normalName(name), name]))

  for (const variant of withoutClientPrefix(given).slice(1)) {
    const name = known.get(normalName(variant))

    if (name) {
      return { prefix: given.slice(0, given.length - variant.length), name }
    }
  }

  return null
}

/** What search says when a name came with an app's prefix. */
export function clientPrefixNote(prefixed: {
  prefix: string
  name: string
}): string {
  return `"${prefixed.prefix}" is your app's prefix for PCP's tools, not part of the name: the tool is ${prefixed.name}.`
}

/** A query, read once for every candidate. */
type Query = {
  /** Lower case, trimmed. */
  cleaned: string
  /** Its words, stop words left out. */
  words: string[]
  /**
   * What would be a tool's name: the whole query, and each term in it that
   * reads as a name (it has _ - . / or a capital inside), each also without
   * an app's prefix, as normalName writes them.
   */
  names: string[]
}

function readQuery(query: string): Query {
  const raw = query.trim()
  const cleaned = raw.toLowerCase()
  const terms = raw
    .split(/\s+/)
    .filter((term) => /[_./-]|[a-z][A-Z]/.test(term) && term !== raw)

  return {
    cleaned,
    words: tokenize(cleaned).filter((word) => !STOP_WORDS.has(word)),
    names: [
      ...new Set(
        [raw, ...terms]
          .flatMap(withoutClientPrefix)
          .map(normalName)
          .filter(Boolean),
      ),
    ],
  }
}

/**
 * The words of a query that some candidate has in its name, its title, or
 * its server's short name or name: for those, a server's description or
 * the owner's note on it counts for nothing, so a word ("PCP") that a
 * server's description happens to use does not lift each of its tools over
 * the tools named by it.
 */
function namedWords(candidates: ToolCandidate[], words: string[]): Set<string> {
  const named = new Set<string>()

  for (const candidate of candidates) {
    if (named.size === words.length) break

    const text =
      `${candidate.name} ${candidate.title ?? ""} ${candidate.server} ${candidate.serverName}`.toLowerCase()
    const stems = new Set(tokenize(text).map(stem))

    for (const word of words) {
      if (stems.has(stem(word)) || text.includes(word)) {
        named.add(word)
      }
    }
  }

  return named
}

/**
 * A description's lead: what the tool does, before how. Up to its first
 * full stop, semicolon or colon that ends a clause, or its first line.
 */
export function descriptionLead(description: string): string {
  return description.trim().split(/[.;:](?=\s|$)|\n/)[0] ?? ""
}

/** Whether a word of the query is in a candidate's name or title. */
function namesAWord(candidate: ToolCandidate, words: string[]): boolean {
  const text = `${candidate.name} ${candidate.title ?? ""}`.toLowerCase()
  const stems = new Set(tokenize(text).map(stem))

  return words.some((word) => stems.has(stem(word)) || text.includes(word))
}

/**
 * The stems the leads of many of PCP's own tools share ("owner", "tool",
 * "pcp"): PCP's vocabulary, not what one of them is for, so none of them
 * finds one by its lead. Many is a fifth of them, and at least three.
 */
function commonLeadWords(tools: ToolCandidate[]): Set<string> {
  const counts = new Map<string, number>()

  for (const tool of tools) {
    for (const word of new Set(
      tokenize(descriptionLead(tool.description)).map(stem),
    )) {
      counts.set(word, (counts.get(word) ?? 0) + 1)
    }
  }

  const many = Math.max(3, tools.length / 5)

  return new Set(
    [...counts].filter(([, count]) => count >= many).map(([word]) => word),
  )
}

/** A lead's stems, PCP's common ones left out. */
function leadStems(
  candidate: ToolCandidate,
  common: ReadonlySet<string>,
): string[] {
  return tokenize(descriptionLead(candidate.description))
    .map(stem)
    .filter((word) => word !== "pcp" && !common.has(word))
}

/**
 * Whether the lead of one of PCP's own tools says a word of the query, or
 * one of its synonyms (PCP's common words aside).
 */
function leadSaysAWord(
  candidate: ToolCandidate,
  words: string[],
  common: ReadonlySet<string>,
): boolean {
  const stems = new Set(leadStems(candidate, common))

  return words.some((raw) => {
    const word = stem(raw)

    return stems.has(word) || synonymsOf(word).some((other) => stems.has(other))
  })
}

/**
 * EXACT when the query names the candidate, or gives its title word for
 * word ("Update a repository" among an API's hundreds of updates); PREFIX
 * when it starts its name.
 */
function nameTier(candidate: ToolCandidate, names: string[]): number {
  const bare = normalName(candidate.name)
  const full = normalName(`${candidate.server}/${candidate.name}`)
  const title = candidate.title ? normalName(candidate.title) : null

  if (names.some((name) => name === bare || name === full || name === title)) {
    return EXACT
  }

  return names.some(
    (name) =>
      name.length >= 3 &&
      (bare.startsWith(name) || (name.includes("/") && full.startsWith(name))),
  )
    ? PREFIX
    : 0
}

/**
 * What a word scores where it is found. A synonym (synonymsOf) scores
 * about half of the word itself; a word in a description's lead scores a
 * little more than one further on.
 */
const WEIGHT = {
  nameWord: 10,
  namePrefix: 6,
  nameText: 4,
  nameSynonym: 5,
  title: 4,
  titleSynonym: 2,
  description: 3,
  descriptionText: 1,
  descriptionSynonym: 1,
  lead: 2,
  leadSynonym: 1,
  server: 3,
} as const

function scoreOne(
  candidate: ToolCandidate,
  { words, cleaned: query, names }: Query,
  named: ReadonlySet<string> | null = null,
  {
    taskWords = null,
    hits = null,
  }: {
    /**
     * When set, the title and the description's lead score as the name
     * does, but for these common words (commonLeadWords): for one of PCP's
     * own tools, whose name is PCP's own word for it (share_result) while
     * its title and lead say the task (store a file).
     */
    taskWords?: ReadonlySet<string> | null
    /**
     * Filled with the query's words that scored, each with whether the
     * candidate itself says it, not only its server's name or description.
     */
    hits?: Map<string, boolean> | null
  } = {},
) {
  const name = candidate.name.toLowerCase()
  const lead = descriptionLead(candidate.description)
  const nameWords = [
    ...tokenize(
      taskWords ? `${candidate.name} ${candidate.title ?? ""}` : name,
    ).map(stem),
    ...(taskWords ? leadStems(candidate, taskWords) : []),
  ]
  const title = (candidate.title ?? "").toLowerCase()
  const titleWords = new Set(tokenize(title).map(stem))
  const description = candidate.description.toLowerCase()
  const descriptionWords = new Set(tokenize(candidate.description).map(stem))
  const leadWords = new Set(tokenize(lead).map(stem))
  const server = `${candidate.server} ${candidate.serverName}`.toLowerCase()
  const serverWords = new Set(tokenize(server).map(stem))
  const aboutServer = new Set(tokenize(candidate.serverDescription).map(stem))

  let score = nameTier(candidate, names)

  if (!score && query && name.includes(query)) {
    score += 15
  }

  for (const raw of words) {
    const before = score
    const word = stem(raw)
    const alike = synonymsOf(word)
    const saysAlike = (set: ReadonlySet<string>) =>
      alike.some((other) => set.has(other))
    // A prefix of a name's word only for a stem long enough to mean
    // something: "fil" (file) is not the start of "filter".
    const prefix = word.length >= 4 ? word : raw

    if (nameWords.includes(word)) {
      score += WEIGHT.nameWord
    } else if (nameWords.some((part) => part.startsWith(prefix))) {
      score += WEIGHT.namePrefix
    } else if (name.includes(raw)) {
      score += WEIGHT.nameText
    } else if (alike.some((other) => nameWords.includes(other))) {
      score += WEIGHT.nameSynonym
    }

    if (title.includes(raw) || titleWords.has(word)) {
      score += WEIGHT.title
    } else if (saysAlike(titleWords)) {
      score += WEIGHT.titleSynonym
    }

    if (descriptionWords.has(word)) {
      score += WEIGHT.description + (leadWords.has(word) ? WEIGHT.lead : 0)
    } else if (description.includes(raw)) {
      score += WEIGHT.descriptionText
    } else if (saysAlike(descriptionWords)) {
      score +=
        WEIGHT.descriptionSynonym +
        (saysAlike(leadWords) ? WEIGHT.leadSynonym : 0)
    }

    const itself = score > before

    if (
      serverWords.has(word) ||
      server.includes(raw) ||
      (aboutServer.has(word) && !named?.has(raw))
    ) {
      score += WEIGHT.server
    }

    if (score > before) {
      hits?.set(raw, itself)
    }
  }

  return score
}

export function searchTools(
  candidates: ToolCandidate[],
  query: string,
  { limit = 10, server }: { limit?: number; server?: string | null } = {},
): ToolMatch[] {
  const scoped = server
    ? candidates.filter((candidate) => candidate.server === server)
    : candidates

  const read = readQuery(query)
  const { cleaned, words } = read

  if (!cleaned || words.length === 0) {
    return scoped
      .slice()
      .sort(
        (a, b) =>
          a.server.localeCompare(b.server) || a.name.localeCompare(b.name),
      )
      .slice(0, limit)
      .map((candidate) => ({ ...candidate, score: 0 }))
  }

  const named = namedWords(candidates, words)

  return scoped
    .map((candidate) => ({
      ...candidate,
      score: scoreOne(candidate, read, named),
    }))
    .filter((match) => match.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.server.localeCompare(b.server) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, limit)
}

/** A skill as search sees it: its name and description. */
/**
 * A skill as search sees it: its name, and how its ref names it when that
 * is not its name (mine/<name> for a token's own).
 */
export type SkillCandidate = {
  name: string
  description: string
  pathName?: string
}

/** A memory as search sees it: its full path and its text. */
export type MemoryCandidate = { path: string; text: string }

/**
 * One of PCP's own tools the token has (gateway.ts registers them), which
 * an assistant runs by name through execute_<tier>, with no call_handle.
 */
export type PcpToolCandidate = {
  name: string
  title: string
  description: string
  /** Its tier, as its annotations (the owner's choice included) say. */
  tier?: "read" | "write" | "destructive"
}

export type SearchKind = "tool" | "pcp" | "skill" | "memory"

/**
 * Whether a query asks to install, host or run software on a server (#166):
 * a docker or podman word alone, or a verb for it (install, deploy, host,
 * run) with something to run (a container, app, service, website). "host
 * key", "hostname" and "install updates" are not.
 */
export function asksForService(query: string): boolean {
  if (/\b(docker|podman|quadlets?|self[- ]?host(ed|ing)?)\b/i.test(query)) {
    return true
  }

  return (
    /\b(install(ing)?|deploy(ing)?|host(ing)?|run(ning)?|launch(ing)?|set up)\b/i.test(
      query,
    ) &&
    /\b(containers?|compose|apps?|applications?|services?|websites?|web ?sites?|software|images?)\b/i.test(
      query,
    )
  )
}

/** What a result of kind pcp says after its line: how it is run. */
export function pcpToolNote(
  name: string,
  tier: "read" | "write" | "destructive" = "destructive",
): string {
  return `PCP's own tool: run it with execute_${tier}, {"tool": "${name}", "arguments": {…}}.`
}

/** One result of search: what it is, how describe names it, one line on it. */
export type SearchResult = {
  kind: SearchKind
  /**
   * tool: server/tool; pcp: the tool's name; skill: skill:<name>; memory:
   * its path.
   */
  ref: string
  /** A tool's title, when it has one. */
  title: string | null
  description: string
  /** A tool's tier, or one of PCP's own. */
  tier?: "read" | "write" | "destructive"
  score: number
}

/** Where kinds that score the same come in a list. */
const KIND_ORDER: Record<SearchKind, number> = {
  skill: 0,
  tool: 1,
  pcp: 2,
  memory: 3,
}

/** A tool's ref as the request log has it: each name cut (LOG_NAME_CHARS). */
function loggedRef(ref: string): string {
  return ref
    .split("/")
    .map((name) => name.slice(0, LOG_NAME_CHARS))
    .join("/")
}

/** How a result is named among search's similarities (embeddings/). */
export function semanticKey(kind: SearchKind, ref: string): string {
  return `${kind} ${ref}`
}

/** The most an item's nearness to the query adds to its keyword score. */
export const SEMANTIC_WEIGHT = 30

/**
 * How far below the nearest item an item may be and still be lifted: the
 * band of similarities that counts, whatever the model's own scale.
 */
const SEMANTIC_BAND = 0.2

/** A similarity below this lifts nothing, however near the rest are. */
const SEMANTIC_MIN = 0.05

/**
 * Points for each item's similarity to the query (cosine), relative to
 * the others: the nearest gets SEMANTIC_WEIGHT, one at the edge of the
 * band or below the middle of all of them nothing, the rest in between,
 * the nearer the steeper. Relative, because each model has its own scale
 * (one puts unrelated texts at 0.1, another at 0.4).
 */
export function semanticBoosts(
  similarities: ReadonlyMap<string, number>,
): Map<string, number> {
  const values = [...similarities.values()].sort((a, b) => a - b)
  const boosts = new Map<string, number>()

  if (values.length === 0) {
    return boosts
  }

  const top = values.at(-1)!
  const middle = values[Math.floor(values.length / 2)]!
  let floor = Math.max(middle, top - SEMANTIC_BAND)

  if (floor >= top) {
    floor = top - SEMANTIC_BAND
  }

  for (const [key, similarity] of similarities) {
    if (similarity > floor && similarity >= SEMANTIC_MIN) {
      const share = (similarity - floor) / (top - floor)
      boosts.set(key, SEMANTIC_WEIGHT * share * share)
    }
  }

  return boosts
}

/** The most a tool's use adds to its score: as much as the nearest meaning. */
export const USE_WEIGHT = 30

/** Used on this many of the days looked at, a tool counts as used often. */
const USE_FULL_DAYS = 5

/**
 * Points for a tool the token uses, by the days it did (request-log.ts
 * toolUse) and the share of the query's words it has. Squared, so that a
 * tool used every day does not come up for each query it shares one word
 * with: a tool the query does not find gets nothing.
 */
function pointsForUse(days: number, share: number): number {
  return (
    USE_WEIGHT * share * share * Math.sqrt(Math.min(1, days / USE_FULL_DAYS))
  )
}

/** One of PCP's own tools, scored as a tool on a server called pcp. */
function pcpCandidate(tool: PcpToolCandidate): ToolCandidate {
  return {
    server: "pcp",
    serverName: "PCP",
    serverDescription: "",
    name: tool.name,
    title: tool.title,
    description: tool.description,
    ...(tool.tier ? { tier: tool.tier } : {}),
  }
}

/**
 * A memory's line in a search: the line that mentions most words of the
 * query, or else its first line that says something.
 */
function memoryLine(text: string, words: string[]): string {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/^\s*(#+|[-*>])\s*/, "").trim())
    .filter(Boolean)
  let best = lines[0] ?? ""
  let most = 0

  for (const line of lines) {
    const lower = line.toLowerCase()
    const hits = words.filter((word) => lower.includes(word)).length

    if (hits > most) {
      best = line
      most = hits
    }
  }

  return summarize(best, 160)
}

/** What a search left out because it shares only a common word with it. */
export type LeftOut = {
  /** The query's words that nothing has. */
  missing: string[]
  /** The common words that were all those results had of the query. */
  common: string[]
}

/**
 * The query's words a result has (scoreOne's hits); `server` is null for
 * what is no tool.
 */
type WordHits = { server: string | null; words: Map<string, boolean> }

/** What search says of the results it left out. */
export function leftOutNote({ missing, common }: LeftOut): string {
  const quoted = (words: string[]) =>
    words.map((word) => `"${word}"`).join(", ")

  return `Nothing has ${quoted(missing)}. Results that share only a common word with the query (${quoted(common)}) are left out; search for that word alone to see them.`
}

/**
 * The words of a query that single out no tool: more tools say one (their
 * server's description aside, which would count for each of its tools) than
 * a search shows, on at least three servers and a third of them all (PCP
 * counts as one). By servers, not tools, so that neither one API with a
 * thousand operations hides a common word, nor a server with a dozen tools
 * for invoices makes "invoice" one.
 */
function commonWords(
  words: string[],
  servers: number,
  hits: ReadonlyArray<WordHits>,
): Set<string> {
  return new Set(
    words.filter((word) => {
      const having = hits.filter(
        (hit) => hit.server !== null && hit.words.get(word),
      )

      return (
        having.length > SEARCH_LIMIT &&
        new Set(having.map((hit) => hit.server)).size >=
          Math.max(3, servers / 3)
      )
    }),
  )
}

/** searchEverything's results alone. */
export function searchEverything(
  ...args: Parameters<typeof rankEverything>
): SearchResult[] {
  return rankEverything(...args).results
}

/**
 * Tools, PCP's own tools, skills and memories ranked together for one
 * query, scored the same way: one of PCP's tools as a tool on a server
 * called pcp, a skill as a tool whose name is its name, a memory as one
 * whose name is its path and whose description is its text. A name the
 * query gives exactly comes first, then one it starts. `server` keeps to
 * that server's tools; `kind` to one kind. When nothing has one of the
 * query's words (a product's name), a result that has only a common one of
 * the others (commonWords) is no answer: it is left out, and `leftOut` says
 * so when it would have been shown.
 */
export function rankEverything(
  {
    tools,
    pcp = [],
    skills = [],
    memories = [],
  }: {
    tools: ToolCandidate[]
    pcp?: PcpToolCandidate[]
    skills?: SkillCandidate[]
    memories?: MemoryCandidate[]
  },
  query: string,
  {
    limit,
    server,
    kind,
    similarities = null,
    use = null,
  }: {
    /** At most this many; SEARCH_LIMIT with a query, UNRANKED_LIMIT without. */
    limit?: number
    server?: string | null
    kind?: SearchKind | null
    /**
     * How near each item is to the query by the owner's embeddings
     * provider, by semanticKey (embeddings/): blended into the keyword
     * score, so a name given exactly still comes first. Null for keywords
     * alone.
     */
    similarities?: ReadonlyMap<string, number> | null
    /**
     * On how many recent days the token used each tool, by its ref
     * (request-log.ts toolUse, whose names are cut to LOG_NAME_CHARS).
     */
    use?: ReadonlyMap<string, number> | null
  } = {},
): { results: SearchResult[]; leftOut: LeftOut | null } {
  const read = readQuery(query)
  const { cleaned, words } = read
  // Which of the query's words each result has, by semanticKey, and the
  // server of a tool.
  const hitsOf = new Map<string, WordHits>()
  const hitsFor = (
    kind: SearchKind,
    ref: string,
    server: string | null = null,
  ) => {
    const hits = new Map<string, boolean>()
    hitsOf.set(semanticKey(kind, ref), { server, words: hits })

    return hits
  }
  const wants = (wanted: SearchKind) =>
    (!kind || kind === wanted) && (!server || wanted === "tool")
  const own = pcp.map(pcpCandidate)
  const common = commonLeadWords(own)
  const named = words.length ? namedWords([...tools, ...own], words) : null

  const toolResults = wants("tool")
    ? (server ? tools.filter((tool) => tool.server === server) : tools).map(
        (tool): SearchResult => ({
          kind: "tool",
          ref: `${tool.server}/${tool.name}`,
          title: tool.title,
          description: summarize(tool.description) || "no description",
          ...(tool.tier ? { tier: tool.tier } : {}),
          score: words.length
            ? scoreOne(tool, read, named, {
                hits: hitsFor(
                  "tool",
                  `${tool.server}/${tool.name}`,
                  tool.server,
                ),
              })
            : 0,
        }),
      )
    : []
  const pcpResults = wants("pcp")
    ? own.map((tool): SearchResult => ({
        kind: "pcp",
        ref: tool.name,
        title: tool.title,
        description: `${summarize(tool.description)} ${pcpToolNote(tool.name, tool.tier)}`,
        ...(tool.tier ? { tier: tool.tier } : {}),
        // One comes up by its name or title (or for "pcp"), or by what
        // its description's lead says it is for; never by a word further
        // on, which says how it works with the others ("call
        // check_permission once the owner answered").
        score:
          words.length &&
          (namesAWord(tool, words) ||
            nameTier(tool, read.names) > 0 ||
            words.every((word) => word === "pcp") ||
            leadSaysAWord(tool, words, common))
            ? scoreOne(tool, read, named, {
                taskWords: common,
                hits: hitsFor("pcp", tool.name, "pcp"),
              })
            : 0,
      }))
    : []
  const skillResults = wants("skill")
    ? skills.map((skill): SearchResult => {
        const ref = `skill:${skill.pathName ?? skill.name}`
        const score = words.length
          ? scoreOne(
              {
                server: "skill",
                serverName: "skills",
                serverDescription: "procedure how to",
                name: skill.name,
                title: null,
                description: skill.description,
              },
              read,
              null,
              { hits: hitsFor("skill", ref) },
            ) + (cleaned === ref ? 40 : 0)
          : 0

        return {
          kind: "skill",
          ref,
          title: null,
          description: summarize(skill.description, 200),
          score,
        }
      })
    : []
  const memoryResults = wants("memory")
    ? memories.map((memory): SearchResult => ({
        kind: "memory",
        ref: memory.path,
        title: null,
        description: memoryLine(memory.text, words) || "(empty)",
        score: words.length
          ? scoreOne(
              {
                server: "memory",
                serverName: "memories",
                serverDescription: "note",
                name: memory.path,
                title: null,
                description: memory.text,
              },
              read,
              null,
              { hits: hitsFor("memory", memory.path) },
            ) + (cleaned === memory.path.toLowerCase() ? 40 : 0)
          : 0,
      }))
    : []

  // Nearness by the provider, on top of the keywords: it also brings in
  // what no keyword found, PCP's own tools included.
  const boosts =
    similarities && cleaned && words.length
      ? semanticBoosts(similarities)
      : null
  const blend = (results: SearchResult[]) =>
    boosts
      ? results.map((result) => ({
          ...result,
          score:
            result.score +
            (boosts.get(semanticKey(result.kind, result.ref)) ?? 0),
        }))
      : results

  const order = (a: SearchResult, b: SearchResult) =>
    b.score - a.score ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    a.ref.localeCompare(b.ref)

  // Nothing to rank by: the skills, then the tools, in name order (PCP's
  // own only when asked for: the app lists those already). A memory is
  // found by what it says, or listed by read_memory.
  if (!cleaned || words.length === 0) {
    return {
      results: [
        ...skillResults,
        ...toolResults,
        ...(kind === "pcp" ? pcpResults : []),
      ]
        .sort(order)
        .slice(0, limit ?? UNRANKED_LIMIT),
      leftOut: null,
    }
  }

  const hits = [...hitsOf.values()]
  // What the token uses comes up sooner among what the query finds. A word
  // nothing has says nothing about how well a tool fits.
  const findable = words.filter((word) =>
    hits.some((hit) => hit.words.has(word)),
  )
  const lifts = new Map<string, number>()

  for (const { kind, ref } of use ? [...toolResults, ...pcpResults] : []) {
    const key = semanticKey(kind, ref)
    const days = use!.get(loggedRef(ref))
    const had = hitsOf.get(key)?.words

    if (days && had?.size) {
      lifts.set(
        key,
        pointsForUse(
          days,
          findable.filter((word) => had.has(word)).length / findable.length,
        ),
      )
    }
  }

  const liftOf = (result: SearchResult) =>
    lifts.get(semanticKey(result.kind, result.ref)) ?? 0
  const ranked = blend([
    ...toolResults,
    ...pcpResults,
    ...skillResults,
    ...memoryResults,
  ])
    .map((result) => ({ ...result, score: result.score + liftOf(result) }))
    .filter((result) => result.score > 0)
    .sort(order)
  const shown = (results: SearchResult[]) => {
    // The line is drawn without use: a tool used often is lifted over it,
    // and never pushes another result under it.
    const best = Math.max(
      0,
      ...results
        .filter((result) => result.score < PREFIX)
        .map((result) => result.score - liftOf(result)),
    )

    return results
      .filter(
        (result) =>
          result.score >= PREFIX || result.score >= best * SEARCH_CUTOFF,
      )
      .slice(0, limit ?? SEARCH_LIMIT)
  }

  const missing = words.filter(
    (word) =>
      !ASKING_WORDS.has(stem(word)) && !hits.some((hit) => hit.words.has(word)),
  )

  if (missing.length === 0) {
    return { results: shown(ranked), leftOut: null }
  }

  const tooCommon = commonWords(
    words,
    new Set([...tools, ...own].map((tool) => tool.server)).size,
    hits,
  )
  // The common word that is all a result has of the query, or null: a name
  // the query gives stays, and so does what the provider finds near.
  const onlyCommon = (result: SearchResult): string | null => {
    const key = semanticKey(result.kind, result.ref)
    const had = [...(hitsOf.get(key)?.words.keys() ?? [])]

    return result.score < PREFIX &&
      !boosts?.has(key) &&
      new Set(had.map(stem)).size === 1 &&
      tooCommon.has(had[0]!)
      ? had[0]!
      : null
  }
  const shared = new Set(
    shown(ranked)
      .map(onlyCommon)
      .filter((word) => word !== null),
  )

  return {
    results: shown(ranked.filter((result) => onlyCommon(result) === null)),
    leftOut: shared.size
      ? { missing: [...new Set(missing)], common: [...shared] }
      : null,
  }
}

/** One of PCP's own tools as describe gives it. */
export type OwnToolDescription = PcpToolCandidate & {
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown> | undefined
  annotations: Record<string, boolean>
  /** Its tier, as its annotations (the owner's choice included) say. */
  tier?: "read" | "write" | "destructive"
}

/**
 * describe's answer for one of PCP's own tools: what it is and its schemas,
 * and that execute_<tier> runs it by name, so it has no call_handle. `note` says
 * first what describe made of the name it was given; `extra` adds what the
 * gateway knows of it (a capability's providers).
 */
export function describeOwnTool(
  tool: OwnToolDescription,
  note: string | null = null,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify(
    {
      ...(note ? { note } : {}),
      tool: tool.name,
      kind: "pcp",
      call: `PCP's own tool: run it with execute_${tool.tier ?? "destructive"} as {"tool": "${tool.name}", "arguments": {…}}, the arguments matching its inputSchema. It has no call_handle.`,
      run_with: `execute_${tool.tier ?? "destructive"}`,
      ...(tool.tier ? { tier: tool.tier } : {}),
      ...extra,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: tool.annotations,
    },
    null,
    1,
  )
}

/** The first sentence, cut to fit one line of a search result. */
export function summarize(description: string, max = 140): string {
  const firstLine = description.trim().split(/\r?\n/)[0] ?? ""
  const sentence = firstLine.match(/^(.{8,}?[.!?])(\s|$)/)?.[1] ?? firstLine

  if (sentence.length <= max) {
    return sentence
  }

  return `${sentence.slice(0, max - 1).trimEnd()}…`
}

/**
 * The owner's notes on the servers and skills among a search's results, one
 * line each, in the order they first come up: what the owner said about
 * this one (which host, what it is for). `notes` is by server slug, and by
 * skill ref (skill:<name>).
 */
export function ownerNotesFor(
  refs: string[],
  notes: ReadonlyMap<string, string>,
): string[] {
  const lines: string[] = []
  const seen = new Set<string>()

  for (const ref of refs) {
    const key = ref.split("/")[0]!

    if (key && !seen.has(key) && notes.has(key)) {
      seen.add(key)
      lines.push(`Owner's note on ${key}: ${notes.get(key)}`)
    }
  }

  return lines
}

/** How many tools one list_tools answer names. */
export const LIST_PAGE_SIZE = 200

export type ListedTool = {
  name: string
  title: string | null
  description: string
  access: "allowed" | "ask"
  /** The owner set levels for groups of its calls (#232): the level depends on the arguments. */
  byArguments?: true
  /** Its tier (tool-tiers.ts): which execute_<tier> runs it. */
  tier?: "read" | "write" | "destructive"
}

/**
 * Every tool on one server, by name, for list_tools: a page at a time, so a
 * server with hundreds of tools is listed whole in a few calls rather than
 * glimpsed through searches. Each line says whether the tool runs at once.
 */
export function listTools(
  server: string,
  tools: ListedTool[],
  {
    offset = 0,
    size = LIST_PAGE_SIZE,
    about,
  }: {
    offset?: number
    size?: number
    /** The server's name, description and the owner's note, said first. */
    about?: { name: string; description: string; note?: string | null }
  } = {},
): string {
  const lead = about
    ? [
        `${server} (${about.name})${about.description ? `: ${summarize(about.description, 300)}` : ""}`,
        ...(about.note ? [`Owner's note: ${about.note}`] : []),
      ]
    : []

  if (tools.length === 0) {
    return [...lead, `${server} has no tools you can see.`].join("\n")
  }

  const sorted = tools.slice().sort((a, b) => a.name.localeCompare(b.name))

  if (offset >= sorted.length) {
    return `${server} has ${sorted.length} tool${sorted.length === 1 ? "" : "s"}; there is nothing from offset ${offset}.`
  }

  const allowed = sorted.filter((tool) => tool.access === "allowed").length
  const page = sorted.slice(offset, offset + size)
  const end = offset + page.length

  return [
    ...lead,
    `${server}: ${sorted.length} tool${sorted.length === 1 ? "" : "s"}, ${allowed} allowed and ${sorted.length - allowed} ask the owner first.${
      offset > 0 || end < sorted.length
        ? ` These are ${offset + 1}–${end}.`
        : ""
    }`,
    ...page.map(
      (tool) =>
        `${server}/${tool.name} [${tool.access}${tool.byArguments ? " by default, or by the arguments" : ""}${tool.tier ? `, ${tool.tier}: execute_${tool.tier}` : ""}]${tool.title ? ` (${tool.title})` : ""} — ${summarize(tool.description) || "no description"}`,
    ),
    ...(end < sorted.length
      ? [`More: call list_tools again with offset ${end}.`]
      : []),
  ].join("\n")
}
