import { checkRateLimit } from "@kaperkunde/security"
import type { CallToolResult } from "@modelcontextprotocol/server"

import { storeTools, type SyncResult } from "../catalogue"
import type { VaultContext } from "../context"
import { db } from "../db"
import { isPcpError, PcpError } from "../errors"
import { newId } from "../ids"
import { linkLastText } from "../owner-link"
import type { ShownText } from "../permission-rules"
import { serverCreateData, type OpenServer } from "../server-meta"
import { setServerStatus, slugify, SUPPORT_URL, uniqueSlug } from "../servers"
import { argumentsResult, familyError, refusalOf } from "../tools/family"
import { readSupportConfig } from "./config"
import { SUPPORT_ASSISTANT_SEND_RATE } from "./limits"
import {
  discardReport,
  findAssistantReport,
  listAssistantReports,
  requireOn,
  sendAssistantReport,
  sendsBy,
  type AssistantReport,
} from "./reports"
import {
  DISCARD_REPORT,
  LIST_REPORTS,
  READ_REPORT,
  SEND_REPORT,
  supportTool,
  supportTools,
  type ReportDone,
  type ReportRead,
  type ReportsListed,
} from "./tools"

/**
 * Reports about PCP as a server of PCP's own (kind "support"), one per
 * vault: so its tools have levels like any tool's, ask to start with, and
 * the owner decides per token and tool whether an assistant is asked for,
 * allowed or blocked. Only what assistants wrote is reached here: a token's
 * own reports, or every assistant's where the owner said so; never the
 * owner's, nor the AI agent's, whose words only the owner lets go.
 */

const NAME = "PCP Support"
const DESCRIPTION =
  "Reports about PCP itself that assistants wrote (report_problem): list and read the ones that wait, send one to PCP's support, or discard a duplicate."

async function findSupportServer(ctx: VaultContext): Promise<string | null> {
  const row = await db().mcpServer.findFirst({
    where: { vaultId: ctx.vaultId, kind: "support" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  })
  return row?.id ?? null
}

const making = new Map<string, Promise<string>>()

/**
 * The vault's server for reports, made once an assistant wrote one, or
 * when the owner opens the Support page (`now`), to set its levels before.
 * Null while there is none.
 */
export async function ensureSupportServer(
  ctx: VaultContext,
  { now = false }: { now?: boolean } = {},
): Promise<string | null> {
  const found = await findSupportServer(ctx)
  if (found) return found

  if (
    !now &&
    !(await db().supportReport.findFirst({
      where: { vaultId: ctx.vaultId, source: "assistant" },
      select: { id: true },
    }))
  ) {
    return null
  }

  if (!(await readSupportConfig(ctx)).on) return null

  const pending = making.get(ctx.vaultId)
  if (pending) return pending

  const made = (async () => {
    const again = await findSupportServer(ctx)
    if (again) return again
    const id = newId()

    await db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "support",
        name: NAME,
        slug: await uniqueSlug(ctx, slugify(NAME)),
        description: DESCRIPTION,
        url: SUPPORT_URL,
        authType: "none",
      }),
    })
    await syncSupportTools(ctx, { id })
    return id
  })()
  making.set(ctx.vaultId, made)

  try {
    return await made
  } finally {
    making.delete(ctx.vaultId)
  }
}

export async function syncSupportTools(
  ctx: VaultContext,
  server: Pick<OpenServer, "id">,
): Promise<SyncResult> {
  const toolCount = await storeTools(ctx, server.id, supportTools())
  await setServerStatus(ctx, server.id, "ok", "", { lastSyncedAt: new Date() })
  return { status: "ok", message: "", toolCount }
}

type Scope = {
  tokenId: string
  publicUrl: string
  /** The owner read this very call and allowed it. */
  ownerAllowed: boolean
}

export async function callSupportTool(
  ctx: VaultContext,
  server: Pick<OpenServer, "slug">,
  toolName: string,
  args: Record<string, unknown>,
  {
    tokenId,
    publicUrl,
    ownerAllowed = false,
  }: { tokenId?: string; publicUrl: string; ownerAllowed?: boolean },
): Promise<CallToolResult> {
  const label = `${server.slug}/${toolName}`
  const tool = supportTool(toolName)

  if (!tool) {
    return familyError(`There is no tool called ${toolName}.`, "not_found")
  }

  const checked = tool.check(args, { handles: false })
  if (!checked.fits) return argumentsResult(label, checked.problems)

  if (!tokenId) {
    throw new PcpError("state", "Reports are handled through a token.")
  }

  try {
    await requireOn(ctx)
    return await run(ctx, toolName, checked.args as Args, {
      tokenId,
      publicUrl,
      ownerAllowed,
    })
  } catch (error) {
    const refusal = refusalOf(error, label)
    if (refusal) return refusal
    throw error
  }
}

type Args = {
  status?: "waiting" | "all"
  report: string
  version: string
}

async function run(
  ctx: VaultContext,
  toolName: string,
  args: Args,
  scope: Scope,
): Promise<CallToolResult> {
  if (toolName === LIST_REPORTS) {
    return list(ctx, args.status ?? "waiting", scope)
  }

  const report = await findAssistantReport(ctx, scope.tokenId, args.report)

  if (!report) {
    throw new PcpError(
      "not_found",
      "There is no such report among the ones you may handle: list_reports has them.",
    )
  }

  switch (toolName) {
    case READ_REPORT:
      return read(report)
    case SEND_REPORT:
      return send(ctx, report, args.version, scope)
    case DISCARD_REPORT:
      return discard(ctx, report, args.version)
    default:
      return familyError(`There is no tool called ${toolName}.`, "not_found")
  }
}

function answer(value: object, text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: value as Record<string, unknown>,
  }
}

const head = (report: AssistantReport) => ({
  id: report.id,
  kind: report.kind,
  status: report.status,
  yours: report.own,
  created_at: report.createdAt.toISOString(),
  issue: report.issue,
})

async function list(
  ctx: VaultContext,
  status: "waiting" | "all",
  { tokenId }: Scope,
): Promise<CallToolResult> {
  const { reports, more } = await listAssistantReports(ctx, tokenId, status)
  const value: ReportsListed = {
    reports: reports.map((report) => ({
      ...head(report),
      starts: report.body.replace(/\s+/g, " ").slice(0, 200),
    })),
    more,
  }

  return answer(
    value,
    value.reports.length === 0
      ? status === "waiting"
        ? "No report waits to be sent."
        : "There are no reports."
      : [
          ...value.reports.map(
            (one) =>
              `${one.id} (${one.kind}, ${one.status}${one.issue ? ` as number ${one.issue}` : ""}${one.yours ? "" : ", another assistant's"}): ${one.starts}`,
          ),
          ...(more ? ["There are more; these are the newest."] : []),
        ].join("\n"),
  )
}

function read(report: AssistantReport): CallToolResult {
  const value: ReportRead = {
    ...head(report),
    text: report.outgoing,
    version: report.basis,
  }

  return answer(
    value,
    `Report ${report.id}, ${report.status}, version ${report.basis}. All that is sent:\n\n${report.outgoing}`,
  )
}

function done(report: AssistantReport, text: string): CallToolResult {
  const value: ReportDone = {
    id: report.id,
    status: report.status as ReportDone["status"],
    issue: report.issue,
    needs_mail_link: report.confirm?.for === "arrives",
  }
  return answer(value, text)
}

function sentWords(report: AssistantReport): string {
  return report.confirm?.for === "arrives"
    ? "Sent, but PCP's support gets it only once the owner opens the link that was mailed to them. Tell them; PCP cannot see whether they did."
    : `Sent: PCP's support has it${report.issue ? ` as number ${report.issue}` : ""}.${report.joined ? " It was reported before, and this was added to it." : ""}`
}

async function send(
  ctx: VaultContext,
  report: AssistantReport,
  version: string,
  { tokenId, publicUrl, ownerAllowed }: Scope,
): Promise<CallToolResult> {
  if (report.status === "sent") {
    return done(report, `${sentWords(report)} Nothing was sent again.`)
  }

  /** What only the owner can go on with, on the report's own page. */
  const toOwner = (message: string, code: "state" | "upstream") =>
    familyError(
      `${message} The report still waits; the owner can send it on its page.\n\n${linkLastText(`${publicUrl}/support/${encodeURIComponent(report.id)}`, "Open the report")}`,
      code,
    )

  if (!sendsBy(await readSupportConfig(ctx))) {
    return toOwner(
      "PCP cannot send reports itself with the support page that is set.",
      "state",
    )
  }

  if (
    !checkRateLimit(`support-send:${tokenId}`, SUPPORT_ASSISTANT_SEND_RATE)
      .allowed
  ) {
    throw new PcpError(
      "state",
      "That is a lot of reports in a short time. Wait ten minutes.",
    )
  }

  try {
    const sent = await sendAssistantReport(ctx, report, version, ownerAllowed)
    return done(sent, sentWords(sent))
  } catch (error) {
    if (isPcpError(error) && error.code === "upstream") {
      return toOwner(error.message, "upstream")
    }
    throw error
  }
}

async function discard(
  ctx: VaultContext,
  report: AssistantReport,
  version: string,
): Promise<CallToolResult> {
  if (report.status !== "discarded") {
    await discardReport(ctx, report.id, version)
  }

  return done(
    { ...report, status: "discarded" },
    "Discarded: this report is not sent.",
  )
}

/**
 * What a waiting call to send or discard a report is about, for the owner's
 * page: the whole text and where it goes, as it would leave now. Null for
 * a call that only reads.
 */
export async function supportCallShown(
  ctx: VaultContext,
  tokenId: string,
  toolName: string,
  args: Record<string, unknown>,
  waiting: boolean,
): Promise<{
  ownerOnly: string[]
  full: ShownText[]
  warning: string | null
} | null> {
  if (toolName !== SEND_REPORT && toolName !== DISCARD_REPORT) {
    return null
  }

  const [config, report] = await Promise.all([
    readSupportConfig(ctx),
    findAssistantReport(ctx, tokenId, String(args.report)),
  ])
  const sends = sendsBy(config)
  const warning = !waiting
    ? null
    : !report
      ? "This report is gone, or this token may not handle it, so allowing this does nothing."
      : report.status !== "waiting"
        ? "This report was already answered, so allowing this does nothing."
        : report.basis !== args.version
          ? "This report changed since the assistant read it, so allowing this does nothing. Say no, and let it read the report again."
          : null

  return {
    ownerOnly:
      toolName === SEND_REPORT
        ? [
            sends === "key"
              ? `Goes to: ${new URL(config.direct!.url).host}, with your key and a random ID of this PCP, as read by you if you allow it yourself`
              : sends === "page"
                ? `Goes to: ${new URL(config.page).host}, ${config.email ? "with your email address for answers, which the Support page shows" : "without an email address"}`
                : "Goes nowhere: PCP cannot send to the support page you set",
          ]
        : [],
    full: report
      ? [
          {
            label: toolName === SEND_REPORT ? "All that is sent" : "The report",
            text: report.outgoing,
          },
        ]
      : [],
    warning,
  }
}
