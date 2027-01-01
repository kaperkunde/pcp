import { afterAnswer } from "../after-answer"
import type { VaultContext } from "../context"
import { keyedHash, sha256Hex } from "../crypto"
import { db } from "../db"
import { invalid, notFound, PcpError } from "../errors"
import { newId } from "../ids"
import { maskKeptText } from "../kept-masks"
import { getTlsConfig } from "../network/tls"
import { vaultOwnerFacts } from "../repos/share-review"
import { openJson, sealJson } from "../sealed"
import { supportEndpoint } from "../upstream"
import { PCP_COMMIT, PCP_VERSION } from "../version"
import {
  checkEmail,
  readSupportConfig,
  rememberSupportEmail,
  type SupportConfig,
} from "./config"
import {
  SUPPORT_AGENT_PER_DAY,
  SUPPORT_ASSISTANT_PER_DAY,
  SUPPORT_ASSISTANT_SENDS_PER_DAY,
  SUPPORT_DAY_MS,
  SUPPORT_EMAILS_OFFERED,
  SUPPORT_KEEP_MS,
  SUPPORT_LISTED,
  SUPPORT_MAX_DETAILS_CHARS,
  SUPPORT_MAX_EMAIL_CHARS,
  SUPPORT_MAX_TEXT_CHARS,
  SUPPORT_SEND_TIMEOUT_MS,
  SUPPORT_STALE_SEND_MS,
} from "./limits"
import { scrubReport } from "./scrub"
import {
  pageEndpoint,
  pageReportsUrl,
  type ReportLog,
  requestPageReport,
  requestReport,
  SupportError,
} from "./send"

/**
 * Reports about PCP itself: a problem or an idea, from the owner (the
 * Support page), an assistant (report_problem) or the owner's AI agent
 * (a trouble in a review). Each is scrubbed (scrub.ts), kept sealed, and
 * shown to the owner exactly as it would leave; it leaves only on their
 * press: sent by PCP, to the support page's app or with their own key, or
 * carried by them to that page. What they wrote and sent in the voice app
 * goes straight on and is not kept (voice/problems.ts). Two exceptions, each
 * the owner's choice: an
 * assistant sends one it may handle at the level they gave it (server.ts),
 * and the agent's go by themselves where they turned that on, without
 * anything the model wrote (`agentTrouble`).
 */

export type ReportSource = "owner" | "assistant" | "agent"
export type ReportKind = "problem" | "idea"
export type ReportStatus =
  "waiting" | "sending" | "sent" | "carried" | "discarded"

type Stored = {
  kind: ReportKind
  text: string
  /** The AI agent's own words: only ever sent once the owner read them. */
  details?: string
  /** Things scrub.ts took out. */
  removed: number
  /** It went by itself, so without `details`. */
  auto?: true
  issue?: number
  /** The host that has it. */
  host?: string
  /** It was added to an issue that was there already. */
  joined?: true
  /** A link the support page mailed, which the owner still has to open. */
  confirm?: Confirm
}

/** `arrives`: the report reaches the team only once the link is opened. */
type Confirm = { email: string; for: "arrives" | "updates" }

export type Report = {
  id: string
  source: ReportSource
  kind: ReportKind
  status: ReportStatus
  /** What the owner may change. */
  body: string
  /** Everything that leaves PCP, to the letter. */
  outgoing: string
  /** A hash of `outgoing`: what the owner agrees to. */
  basis: string
  removed: number
  auto: boolean
  issue: number | null
  /** The host it was sent to. */
  host: string | null
  /** It joined an issue that was reported before. */
  joined: boolean
  confirm: Confirm | null
  createdAt: Date
}

/** A report as an assistant that may handle it has it. */
export type AssistantReport = Report & {
  /** Its own token wrote it. */
  own: boolean
}

type Row = {
  id: string
  source: string
  tokenId: string | null
  status: string
  sealed: Uint8Array
  createdAt: Date
  changedAt: Date
}

function aad(id: string): string {
  return `support_report:${id}`
}

const FROM: Record<ReportSource, string> = {
  owner: "Written by the owner of a PCP.",
  assistant: "Written by an assistant that uses PCP, read by its owner.",
  agent: "From PCP's AI agent, which reviews permission requests.",
}

function stale(row: Pick<Row, "status" | "changedAt">): boolean {
  return (
    row.status === "sending" &&
    row.changedAt.getTime() < Date.now() - SUPPORT_STALE_SEND_MS
  )
}

function openReport(ctx: VaultContext, row: Row): Report {
  const stored = openJson<Stored>(ctx.dek, aad(row.id), row.sealed)!
  const source = row.source as ReportSource
  const body =
    stored.details && !stored.auto
      ? `${stored.text}\n\nIn the agent's words: ${stored.details}`
      : stored.text
  const outgoing = [
    `${stored.kind === "idea" ? "Idea" : "Problem"}: ${body}`,
    [
      "---",
      FROM[source],
      `PCP ${PCP_VERSION}${PCP_COMMIT ? ` (${PCP_COMMIT.slice(0, 12)})` : ""}`,
    ].join("\n"),
  ].join("\n\n")

  return {
    id: row.id,
    source,
    kind: stored.kind,
    status: stale(row) ? "waiting" : (row.status as ReportStatus),
    body,
    outgoing,
    basis: sha256Hex(outgoing),
    removed: stored.removed,
    auto: stored.auto === true,
    issue: stored.issue ?? null,
    host: stored.host ?? null,
    joined: stored.joined === true,
    confirm: stored.confirm ?? null,
    createdAt: row.createdAt,
  }
}

export async function requireOn(ctx: VaultContext) {
  const config = await readSupportConfig(ctx)

  if (!config.on) {
    throw new PcpError(
      "state",
      "Reporting problems is switched off in this PCP.",
    )
  }

  return config
}

/** The row for a content key: made now, or the one that was there. */
async function keep(
  ctx: VaultContext,
  fields: { source: ReportSource; tokenId?: string; contentKey: string },
  stored: Stored,
): Promise<{ row: Row; created: boolean }> {
  const id = newId()

  try {
    const row = await db().supportReport.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        source: fields.source,
        tokenId: fields.tokenId ?? null,
        status: "waiting",
        contentKey: fields.contentKey,
        sealed: sealJson(ctx.dek, aad(id), stored),
      },
    })
    return { row, created: true }
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "P2002") {
      throw error
    }
  }

  const row = await findByKey(ctx, fields.contentKey)

  if (!row) {
    throw new PcpError("state", "The report changed meanwhile. Try again.")
  }

  return { row, created: false }
}

function findByKey(ctx: VaultContext, contentKey: string): Promise<Row | null> {
  return db().supportReport.findUnique({
    where: { vaultId_contentKey: { vaultId: ctx.vaultId, contentKey } },
  })
}

function madeToday(
  ctx: VaultContext,
  where: { source: ReportSource; tokenId?: string },
): Promise<number> {
  return db().supportReport.count({
    where: {
      vaultId: ctx.vaultId,
      ...where,
      createdAt: { gt: new Date(Date.now() - SUPPORT_DAY_MS) },
    },
  })
}

/**
 * A report in the owner's or an assistant's words, waiting for the owner.
 * The same text again is the same report, with what came of it since; one
 * the owner discarded opens again only when they write it themselves.
 */
export async function writeReport(
  ctx: VaultContext,
  input: {
    kind: ReportKind
    text: string
    publicUrl: string
    /** The assistant's token; the owner's own when left out. */
    tokenId?: string
  },
): Promise<Report> {
  await requireOn(ctx)
  const source = input.tokenId ? "assistant" : "owner"
  const written = input.text.trim()

  if (!written) {
    throw invalid("Write what went wrong, or what your idea is.")
  }

  if (written.length > SUPPORT_MAX_TEXT_CHARS) {
    throw invalid(`Keep it under ${SUPPORT_MAX_TEXT_CHARS} characters.`)
  }

  const contentKey = keyedHash(
    ctx.dek,
    "pcp support report",
    JSON.stringify([source, input.tokenId ?? null, input.kind, written]),
  )
  const before = await findByKey(ctx, contentKey)

  if (before) {
    if (source === "owner" && before.status === "discarded") {
      await setStatus(ctx, before.id, ["discarded"], "waiting")
      return (await readReport(ctx, before.id))!
    }
    return openReport(ctx, before)
  }

  if (
    input.tokenId &&
    (await madeToday(ctx, { source, tokenId: input.tokenId })) >=
      SUPPORT_ASSISTANT_PER_DAY
  ) {
    throw new PcpError(
      "state",
      `This token already reported ${SUPPORT_ASSISTANT_PER_DAY} problems today. Tell the owner instead; they can report it on PCP's Support page.`,
    )
  }

  const { text, removed } = scrubReport(
    input.tokenId ? await maskKeptText(ctx, input.tokenId, written) : written,
    {
      facts: await vaultOwnerFacts(ctx, { publicUrl: input.publicUrl }),
      max: SUPPORT_MAX_TEXT_CHARS,
    },
  )
  const { row } = await keep(
    ctx,
    { source, tokenId: input.tokenId, contentKey },
    { kind: input.kind, text, removed },
  )
  return openReport(ctx, row)
}

/** What the AI agent can run into, each in PCP's words (`agentTrouble`). */
export const AGENT_TROUBLES = {
  tool_failed:
    "A tool the AI agent called while it reviewed a permission request did not work.",
  conflicting_instructions:
    "The AI agent was given instructions that contradict each other while it reviewed a permission request.",
  missing_information:
    "The AI agent could not judge a permission request because PCP left something out.",
  internal_error: "A review of a permission request failed inside PCP.",
} as const

export type AgentTrouble = keyof typeof AGENT_TROUBLES

/**
 * Notes a trouble the AI agent ran into. Its text is PCP's own words and
 * `facts` (a kind of request, a kind of server: never a name); what the
 * model wrote is `details`, scrubbed, for the owner to read first. The same
 * trouble (`same`) is kept once and at most SUPPORT_AGENT_PER_DAY in a day.
 * Where the owner turned that on it is sent after the answer, without
 * `details`. Never throws: a review goes on whatever comes of it.
 */
export async function agentTrouble(
  ctx: VaultContext,
  input: {
    trouble: AgentTrouble
    facts: string[]
    same: readonly (string | null)[]
    details?: string
    /** Texts that must not be in `details`: the request's arguments. */
    values: readonly string[]
    tokenId: string
    publicUrl: string
  },
): Promise<"noted" | "known" | "limit" | "off"> {
  try {
    const config = await readSupportConfig(ctx)

    if (!config.on || config.agent === "off") {
      return "off"
    }

    const contentKey = keyedHash(
      ctx.dek,
      "pcp support report",
      JSON.stringify(["agent", input.trouble, ...input.same]),
    )

    if (await findByKey(ctx, contentKey)) {
      return "known"
    }

    if ((await madeToday(ctx, { source: "agent" })) >= SUPPORT_AGENT_PER_DAY) {
      return "limit"
    }

    const details = input.details?.trim()
      ? scrubReport(await maskKeptText(ctx, input.tokenId, input.details), {
          facts: await vaultOwnerFacts(ctx, { publicUrl: input.publicUrl }),
          values: input.values,
          max: SUPPORT_MAX_DETAILS_CHARS,
        })
      : null
    const { row, created } = await keep(
      ctx,
      { source: "agent", contentKey },
      {
        kind: "problem",
        text: [AGENT_TROUBLES[input.trouble], ...input.facts].join("\n"),
        ...(details?.text ? { details: details.text } : {}),
        removed: details?.removed ?? 0,
      },
    )

    if (!created) {
      return "known"
    }

    if (config.agent === "auto" && config.direct) {
      const go = () => sendByItself(ctx, row.id)

      if (!afterAnswer(go)) {
        await go()
      }
    }

    return "noted"
  } catch (error) {
    console.error("[support] a trouble could not be noted", {
      error: error instanceof Error ? error.name : "unknown",
    })
    return "off"
  }
}

/** The agent's report, sent without the owner: a failure leaves it waiting. */
async function sendByItself(ctx: VaultContext, id: string): Promise<void> {
  try {
    const config = await readSupportConfig(ctx)

    if (config.on && config.agent === "auto") {
      await deliver(ctx, id, { auto: true })
    }
  } catch (error) {
    console.error("[support] a report was not sent", {
      error: error instanceof Error ? error.message : "unknown",
    })
  }
}

async function findRow(ctx: VaultContext, id: string): Promise<Row | null> {
  return db().supportReport.findFirst({ where: { id, vaultId: ctx.vaultId } })
}

export async function readReport(
  ctx: VaultContext,
  id: string,
): Promise<Report | null> {
  const row = await findRow(ctx, id)
  return row ? openReport(ctx, row) : null
}

/** The newest reports, for the Support page. */
export async function listReports(ctx: VaultContext): Promise<Report[]> {
  const rows = await db().supportReport.findMany({
    where: { vaultId: ctx.vaultId },
    orderBy: { createdAt: "desc" },
    take: SUPPORT_LISTED,
  })
  return rows.map((row) => openReport(ctx, row))
}

/**
 * What a token may handle: the reports it wrote itself, and those of other
 * assistants where the owner said so. Never the owner's or the AI agent's.
 */
async function handledBy(ctx: VaultContext, tokenId: string) {
  const { shared } = await readSupportConfig(ctx)
  return {
    vaultId: ctx.vaultId,
    source: "assistant",
    ...(shared ? {} : { tokenId }),
  }
}

export async function findAssistantReport(
  ctx: VaultContext,
  tokenId: string,
  id: string,
): Promise<AssistantReport | null> {
  const row = await db().supportReport.findFirst({
    where: { ...(await handledBy(ctx, tokenId)), id },
  })
  return row ? { ...openReport(ctx, row), own: row.tokenId === tokenId } : null
}

/** The newest reports a token may handle. */
export async function listAssistantReports(
  ctx: VaultContext,
  tokenId: string,
  status: "waiting" | "all",
): Promise<{ reports: AssistantReport[]; more: boolean }> {
  const rows = await db().supportReport.findMany({
    where: {
      ...(await handledBy(ctx, tokenId)),
      // A send that crashed still waits (`stale`), so it is looked at too.
      ...(status === "waiting"
        ? { status: { in: ["waiting", "sending"] } }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    take: SUPPORT_LISTED + 1,
  })
  return {
    reports: rows
      .slice(0, SUPPORT_LISTED)
      .map((row) => ({
        ...openReport(ctx, row),
        own: row.tokenId === tokenId,
      }))
      .filter((report) => status === "all" || report.status === "waiting"),
    more: rows.length > SUPPORT_LISTED,
  }
}

/** Moves a report on, if it is still in one of `from`. */
async function setStatus(
  ctx: VaultContext,
  id: string,
  from: ReportStatus[],
  to: ReportStatus,
  stored?: Stored,
): Promise<boolean> {
  const { count } = await db().supportReport.updateMany({
    where: { id, vaultId: ctx.vaultId, status: { in: from } },
    data: {
      status: to,
      changedAt: new Date(),
      ...(stored ? { sealed: sealJson(ctx.dek, aad(id), stored) } : {}),
    },
  })
  return count === 1
}

const MOVED = "This report was already answered. Open the page again."
const CHANGED =
  "The report changed since you opened it. Read it again before you send or discard it."

/** The owner's own wording of a waiting report, scrubbed again. */
export async function editReport(
  ctx: VaultContext,
  id: string,
  input: { text: string; publicUrl: string },
): Promise<void> {
  const row = await findRow(ctx, id)

  if (!row) {
    throw notFound("report")
  }

  if (!input.text.trim()) {
    throw invalid("Leave some text, or discard the report.")
  }

  if (input.text.trim().length > SUPPORT_MAX_TEXT_CHARS) {
    throw invalid(`Keep it under ${SUPPORT_MAX_TEXT_CHARS} characters.`)
  }

  const { kind } = openReport(ctx, row)
  const { text, removed } = scrubReport(input.text, {
    facts: await vaultOwnerFacts(ctx, { publicUrl: input.publicUrl }),
    max: SUPPORT_MAX_TEXT_CHARS,
  })

  if (
    !(await setStatus(ctx, id, ["waiting"], "waiting", { kind, text, removed }))
  ) {
    throw new PcpError("state", MOVED)
  }
}

/** `basis`: only while it says what an assistant read. */
export async function discardReport(
  ctx: VaultContext,
  id: string,
  basis?: string,
): Promise<void> {
  const row = await findRow(ctx, id)

  if (!row || openReport(ctx, row).status !== "waiting") {
    throw new PcpError("state", MOVED)
  }

  if (basis !== undefined && openReport(ctx, row).basis !== basis) {
    throw new PcpError("state", CHANGED)
  }

  // The row as read, so an edit or a send in between stops it.
  const { count } = await db().supportReport.updateMany({
    where: {
      id,
      vaultId: ctx.vaultId,
      status: row.status,
      changedAt: row.changedAt,
    },
    data: { status: "discarded", changedAt: new Date() },
  })

  if (count !== 1) {
    throw new PcpError("state", MOVED)
  }
}

/** The owner took the text to the support page, which says if it arrived. */
export async function carryReport(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  await requireOn(ctx)

  if (!(await setStatus(ctx, id, ["waiting", "carried"], "carried"))) {
    throw new PcpError("state", MOVED)
  }
}

/** How PCP sends a report, or null where only the owner can take it. */
export function sendsBy(config: SupportConfig): "key" | "page" | null {
  return config.direct ? "key" : pageReportsUrl(config.page) ? "page" : null
}

/**
 * Posts a text to where reports go: with the owner's key, else to the support
 * page's app (`sendsBy` says that there is one). The same `sendKey` again is
 * the same report there.
 */
export async function handOver(
  ctx: VaultContext,
  config: SupportConfig,
  {
    text,
    logs,
    email,
    vouched,
  }: { text: string; logs?: ReportLog[]; email: string; vouched: boolean },
  sendKey: string,
  timeoutMs: number,
): Promise<{
  issue: number | null
  host: string
  merged: boolean
  confirm: Confirm["for"] | null
}> {
  const signal = AbortSignal.timeout(timeoutMs)

  if (config.direct && config.reporter) {
    const endpoint = await supportEndpoint(ctx, config.direct)
    const { issue, merged } = await requestReport(
      endpoint,
      { reporter: config.reporter, text, vouched, logs },
      sendKey,
      signal,
    )
    return { issue, merged, host: new URL(endpoint.url).host, confirm: null }
  }

  const endpoint = pageEndpoint(pageReportsUrl(config.page)!)
  const { issue, confirm } = await requestPageReport(
    endpoint,
    { text, logs, ...(email ? { email } : {}) },
    sendKey,
    signal,
  )
  // Without a key the answer does not tell whether the issue is a new one.
  return { issue, merged: false, host: new URL(endpoint.url).host, confirm }
}

/** Whether another report of this vault got the same number at that host. */
async function hasIssue(
  ctx: VaultContext,
  id: string,
  host: string,
  issue: number,
): Promise<boolean> {
  const rows = await db().supportReport.findMany({
    where: { vaultId: ctx.vaultId, status: "sent", id: { not: id } },
  })
  return rows
    .map((row) => openReport(ctx, row))
    .some((report) => report.issue === issue && report.host === host)
}

/**
 * Email addresses PCP has of the owner's, to choose one for answers: the one
 * they gave for HTTPS first, then those of their servers. Offered, never
 * filled in: they gave them for something else.
 */
export async function knownEmails(ctx: VaultContext): Promise<string[]> {
  const [tls, facts] = await Promise.all([getTlsConfig(), vaultOwnerFacts(ctx)])

  return [...new Set([...(tls?.email ? [tls.email] : []), ...facts.emails])]
    .filter((email) => email.length <= SUPPORT_MAX_EMAIL_CHARS)
    .slice(0, SUPPORT_EMAILS_OFFERED)
}

/**
 * Sends a report the owner agreed to, exactly as it was shown (`basis`).
 * `remember` keeps the address for the next ones, once this one went.
 */
export async function sendReport(
  ctx: VaultContext,
  id: string,
  basis: string,
  email = "",
  remember = false,
): Promise<Report> {
  const address = checkEmail(email)
  await deliver(ctx, id, { basis, email: address })

  if (remember && address) {
    await rememberSupportEmail(ctx, address)
  }

  return (await readReport(ctx, id))!
}

/**
 * Sends a waiting report for an assistant the owner's level lets through,
 * exactly as it read it (`basis`), with the email address the owner set.
 * `ownerAllowed`: the owner read this very report on the request and said yes.
 */
export async function sendAssistantReport(
  ctx: VaultContext,
  report: AssistantReport,
  basis: string,
  ownerAllowed = false,
): Promise<AssistantReport> {
  const { email } = await readSupportConfig(ctx)
  await deliver(ctx, report.id, {
    basis,
    email: email ?? "",
    assistant: true,
    ownerAllowed,
  })
  return { ...(await readReport(ctx, report.id))!, own: report.own }
}

/** Assistants' reports that left in the last day, or are leaving now. */
function assistantSends(ctx: VaultContext): Promise<number> {
  return db().supportReport.count({
    where: {
      vaultId: ctx.vaultId,
      source: "assistant",
      status: { in: ["sending", "sent"] },
      changedAt: { gt: new Date(Date.now() - SUPPORT_DAY_MS) },
    },
  })
}

async function deliver(
  ctx: VaultContext,
  id: string,
  how:
    | { basis: string; email: string; assistant?: false }
    | { basis: string; email: string; assistant: true; ownerAllowed: boolean }
    | { auto: true },
): Promise<void> {
  const byAssistant = "basis" in how && how.assistant === true
  const config = await requireOn(ctx)

  if (!sendsBy(config) || ("auto" in how && !config.direct)) {
    throw new PcpError(
      "state",
      "PCP cannot send reports itself: take this one to the support page.",
    )
  }

  const row = await findRow(ctx, id)

  if (!row) {
    throw notFound("report")
  }

  // Sent already, but it only arrives with a link the owner may not have got.
  const again =
    !byAssistant &&
    row.status === "sent" &&
    openReport(ctx, row).confirm?.for === "arrives"

  // One send at a time; the row as read, so an edit in between stops it.
  const { count } = await db().supportReport.updateMany({
    where: {
      id,
      vaultId: ctx.vaultId,
      changedAt: row.changedAt,
      status: stale(row)
        ? "sending"
        : {
            // One the owner took to the page may have arrived already.
            in: [
              "waiting",
              ...(byAssistant ? [] : ["carried"]),
              ...(again ? ["sent"] : []),
            ],
          },
    },
    data: { status: "sending", changedAt: new Date() },
  })

  if (count !== 1) {
    throw new PcpError("state", MOVED)
  }

  const stored: Stored = {
    ...openJson<Stored>(ctx.dek, aad(id), row.sealed)!,
    ...("auto" in how ? { auto: true as const } : {}),
  }
  const report = openReport(ctx, {
    ...row,
    sealed: sealJson(ctx.dek, aad(id), stored),
  })

  try {
    if ("basis" in how && report.basis !== how.basis) {
      throw new PcpError("state", CHANGED)
    }

    // Counted with this one claimed, so several at once cannot pass it.
    if (
      byAssistant &&
      (await assistantSends(ctx)) > SUPPORT_ASSISTANT_SENDS_PER_DAY
    ) {
      throw new PcpError(
        "state",
        `Assistants' reports already went out ${SUPPORT_ASSISTANT_SENDS_PER_DAY} times today. This one waits: send it tomorrow, or let the owner send it on PCP's Support page.`,
      )
    }

    const email = "basis" in how ? how.email : ""
    // Only what the owner read and let go: never what a level or the AI
    // agent let through, whose words a stranger's text may have shaped.
    const vouched = "basis" in how && (!how.assistant || how.ownerAllowed)
    const { issue, host, merged, confirm } = await handOver(
      ctx,
      config,
      { text: report.outgoing, email, vouched },
      // The same words and address again are not a second report.
      keyedHash(
        ctx.dek,
        "pcp support send",
        JSON.stringify([report.id, report.outgoing, email]),
      ),
      SUPPORT_SEND_TIMEOUT_MS,
    )
    const joined =
      merged || (issue !== null && (await hasIssue(ctx, id, host, issue)))
    await setStatus(ctx, id, ["sending"], "sent", {
      ...stored,
      ...(issue !== null ? { issue } : {}),
      host,
      joined: joined || undefined,
      confirm: confirm ? { email, for: confirm } : undefined,
    })
  } catch (error) {
    await setStatus(ctx, id, ["sending"], again ? "sent" : "waiting")
    throw error instanceof SupportError
      ? new PcpError("upstream", error.message)
      : error
  }
}

/** The bell's line for reports that wait for the owner. */
export async function supportNotices(ctx: VaultContext): Promise<
  Array<{
    id: string
    kind: "support"
    title: string
    href: string
    detail: string
  }>
> {
  const waiting = await db().supportReport.findMany({
    where: {
      vaultId: ctx.vaultId,
      status: "waiting",
      source: { in: ["assistant", "agent"] },
    },
    select: { id: true, source: true },
    orderBy: { createdAt: "asc" },
  })

  if (waiting.length === 0 || !(await readSupportConfig(ctx)).on) {
    return []
  }

  const [first] = waiting

  return [
    {
      id: "support",
      kind: "support",
      title:
        waiting.length > 1
          ? `${waiting.length} reports about PCP wait for you`
          : first!.source === "agent"
            ? "Your AI agent ran into a problem with PCP"
            : "An assistant wants to report a problem with PCP",
      href: waiting.length > 1 ? "/support" : `/support/${first!.id}`,
      detail: "Read it, then send it or discard it",
    },
  ]
}

/** Removes reports past their time, whatever came of them. */
export async function pruneSupportReports(now = new Date()): Promise<number> {
  const { count } = await db().supportReport.deleteMany({
    where: { createdAt: { lte: new Date(now.getTime() - SUPPORT_KEEP_MS) } },
  })
  return count
}
