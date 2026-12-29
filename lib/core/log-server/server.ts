import type { CallToolResult } from "@modelcontextprotocol/server"

import { storeTools, type SyncResult } from "../catalogue"
import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, PcpError } from "../errors"
import { newId } from "../ids"
import { sealedLevelName } from "../level-names"
import {
  readRequestLog,
  type LogOutcome,
  type LoggedCall,
  type RequestLogEntry,
} from "../request-log"
import { serverCreateData, type OpenServer } from "../server-meta"
import { LOG_URL, setServerStatus, slugify, uniqueSlug } from "../servers"
import { addToReach, settleReach } from "../token-group-rows"
import { TOKEN_NAME_SELECT, tokenName } from "../token-names"
import { argumentsResult, familyError, refusalOf } from "../tools/family"
import {
  ASSISTANT_LOG_LINES,
  logTool,
  logTools,
  READ_OTHER_LOGS,
  READ_OWN_LOG,
  type OtherLogs,
  type OwnLog,
} from "./tools"

/**
 * The request log as a server of PCP's own (kind "log"), one per vault: so
 * reading it has levels like any tool. A token's own log is allowed for all
 * tokens from the start and other assistants' asks the owner; both are the
 * owner's to change, per token or for all.
 *
 * What an assistant reads is less than the Log page shows. The AI agent's
 * lines, which carry the id of the token whose request it reviewed, are
 * never in it: a review is the owner's to read. Nor are the owner's phone's
 * lines, whose token is no assistant's, or a deleted token's, of which PCP
 * no longer knows whose it was. Another assistant's line is its tool, server,
 * time and outcome alone.
 */

const NAME = "PCP Log"
const DESCRIPTION =
  "The request log of PCP itself: which tools assistants called, when, and how it went. An assistant's own calls, or with the owner's permission other assistants'."

/** The lines of the owner's AI agent (lib/core/agent/), never an assistant's. */
const AGENT_LOG_TOOL = "ai_agent"

async function findLogServer(ctx: VaultContext): Promise<string | null> {
  const row = await db().mcpServer.findFirst({
    where: { vaultId: ctx.vaultId, kind: "log" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  })
  return row?.id ?? null
}

const making = new Map<string, Promise<string>>()

/** The vault's server for its log, made on its first request. */
export async function ensureLogServer(ctx: VaultContext): Promise<string> {
  const found = await findLogServer(ctx)
  if (found) return found

  const pending = making.get(ctx.vaultId)
  if (pending) return pending

  const made = (async () => {
    const again = await findLogServer(ctx)
    if (again) return again
    const id = newId()
    await makeLogServer(ctx, id)
    await syncLogTools(ctx, { id })
    return id
  })()
  making.set(ctx.vaultId, made)

  try {
    return await made
  } finally {
    making.delete(ctx.vaultId)
  }
}

/**
 * The row with what holds from the start, in one transaction: its own log
 * allowed for all tokens, and in reach of the tokens there are, also those
 * that reach only some servers, or theirs would have no log to read.
 */
async function makeLogServer(ctx: VaultContext, id: string): Promise<void> {
  const slug = await uniqueSlug(ctx, slugify(NAME))

  await db().$transaction(async (tx) => {
    await tx.mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "log",
        name: NAME,
        slug,
        description: DESCRIPTION,
        url: LOG_URL,
        authType: "none",
      }),
    })

    const { key, sealed } = sealedLevelName(
      ctx,
      "vault_tool_access",
      id,
      id,
      READ_OWN_LOG,
    )
    await tx.vaultToolAccess.create({
      data: {
        vaultId: ctx.vaultId,
        serverId: id,
        toolName: key,
        sealed,
        access: "allowed",
      },
    })

    const some = {
      vaultId: ctx.vaultId,
      allowAllServers: false,
      revokedAt: null,
      voiceDevice: false,
    }

    // Groups first: what a group reaches, its members get from it.
    for (const group of await tx.apiToken.findMany({
      where: { ...some, isGroup: true },
      select: { id: true, servers: { select: { serverId: true } } },
    })) {
      await settleReach(ctx, tx, group.id, {
        servers: {
          all: false,
          ids: new Set([...group.servers.map((link) => link.serverId), id]),
        },
      })
    }

    for (const token of await tx.apiToken.findMany({
      where: { ...some, isGroup: false, servers: { none: { serverId: id } } },
      select: { id: true },
    })) {
      await addToReach(ctx, token.id, { serverId: id }, tx)
    }
  })
}

export async function syncLogTools(
  ctx: VaultContext,
  server: Pick<OpenServer, "id">,
): Promise<SyncResult> {
  const toolCount = await storeTools(ctx, server.id, logTools())
  await setServerStatus(ctx, server.id, "ok", "", { lastSyncedAt: new Date() })
  return { status: "ok", message: "", toolCount }
}

type Filters = {
  assistant?: string
  outcome?: LogOutcome
  text?: string
  limit?: number
  before?: string
}

export async function callLogTool(
  ctx: VaultContext,
  server: Pick<OpenServer, "slug">,
  toolName: string,
  args: Record<string, unknown>,
  { tokenId }: { tokenId?: string },
): Promise<CallToolResult> {
  const label = `${server.slug}/${toolName}`
  const tool = logTool(toolName)

  if (!tool) {
    return familyError(`There is no tool called ${toolName}.`, "not_found")
  }

  const checked = tool.check(args, { handles: false })
  if (!checked.fits) return argumentsResult(label, checked.problems)

  if (!tokenId) {
    throw new PcpError("state", "The log is read through a token.")
  }

  try {
    const filters = checked.args as Filters
    return toolName === READ_OTHER_LOGS
      ? await readOthers(ctx, tokenId, filters)
      : await readOwn(ctx, tokenId, filters)
  } catch (error) {
    const refusal = refusalOf(error, label)
    if (refusal) return refusal
    throw error
  }
}

const page = (
  ctx: VaultContext,
  { outcome, text, limit, before }: Filters,
  where: (entry: RequestLogEntry) => boolean,
) => {
  const needle = text?.toLowerCase()

  return readRequestLog(ctx, {
    outcome,
    cursor: before,
    limit: limit ?? ASSISTANT_LOG_LINES,
    where: (entry) =>
      entry.tool !== AGENT_LOG_TOOL &&
      where(entry) &&
      // Here rather than as the page's search, which looks at a secret's
      // name too: a hit would tell that another assistant used it.
      (!needle ||
        [entry.tool, entry.server, entry.upstreamTool].some((name) =>
          name?.toLowerCase().includes(needle),
        )),
  })
}

const line = (entry: LoggedCall) => ({
  at: entry.ts,
  tool: entry.tool,
  server: entry.server ?? null,
  server_tool: entry.upstreamTool ?? null,
  outcome: entry.outcome,
  ms: entry.ms,
})

async function readOwn(
  ctx: VaultContext,
  tokenId: string,
  filters: Filters,
): Promise<CallToolResult> {
  const { entries, next } = await page(
    ctx,
    filters,
    (entry) => entry.tokenId === tokenId,
  )
  const value: OwnLog = {
    calls: entries.map((entry) => ({
      ...line(entry),
      error: entry.error ?? null,
      request: entry.request ?? null,
      secret: entry.secret ?? null,
      typed_at: entry.origin ?? null,
      exit: entry.exit ?? null,
      repeated: entry.rerun === true,
    })),
    next,
  }

  return answer(value)
}

async function readOthers(
  ctx: VaultContext,
  tokenId: string,
  filters: Filters,
): Promise<CallToolResult> {
  // Revoked ones too: what they did is still in the log.
  const rows = await db().apiToken.findMany({
    where: {
      vaultId: ctx.vaultId,
      isGroup: false,
      voiceDevice: false,
      id: { not: tokenId },
    },
    select: TOKEN_NAME_SELECT,
  })
  const names = new Map(rows.map((row) => [row.id, tokenName(ctx, row)]))
  const wanted = filters.assistant
  const chosen = new Set(
    [...names].flatMap(([id, name]) =>
      wanted === undefined || name === wanted ? [id] : [],
    ),
  )

  if (wanted !== undefined && chosen.size === 0) {
    throw invalid(
      `No other assistant is called "${wanted}". list_token_groups has the names; your own calls are in ${READ_OWN_LOG}.`,
    )
  }

  const { entries, next } = await page(ctx, filters, (entry) =>
    chosen.has(entry.tokenId),
  )
  const value: OtherLogs = {
    calls: entries.map((entry) => ({
      assistant: names.get(entry.tokenId) ?? "",
      ...line(entry),
    })),
    next,
  }

  return answer(value)
}

/** As JSON in the text too: execute passes on the text, and it has it all. */
function answer(value: OwnLog | OtherLogs): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  }
}
