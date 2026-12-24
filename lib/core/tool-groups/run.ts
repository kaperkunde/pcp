import { answerValue } from "../answers"
import { checkCallArguments } from "../call-arguments"
import { runProgram } from "../code/run"
import type { Executor } from "../code/types"
import type { VaultContext } from "../context"
import { db } from "../db"
import { PcpError } from "../errors"
import { hiddenCharacter } from "../memories"
import { defaultExecutor, type PermissionExecutor } from "../permissions"
import { openServer, type OpenServer } from "../server-meta"
import { openTool, TOOL_SCHEMA_SELECT, toolNameWhere } from "../tool-rows"
import { toolTier } from "../tool-tiers"
import { needsConnecting } from "../upstream"

import {
  GROUP_SCRIPT_TIMEOUT_MS,
  MAX_GROUP_ANSWER_CHARS,
  MAX_GROUP_SCRIPT_CALLS,
  MAX_GROUP_VALUE_CHARS,
} from "./limits"
import type { Grouping } from "./rows"
import { cleanLabel } from "./rows"

/**
 * A grouping's two programs (#232): `canonical` turns the value of the
 * grouped argument into its canonical id, `label` turns a canonical id
 * into a name for PCP's pages. Each is run as a wrapper's programs are
 * (code/run.ts runProgram: a fresh QuickJS instance, the value handed in
 * as text and read as `args`, whatever the program returns the answer), and
 * its only way out is `pcp.call` to a tool the grouping lists, of the
 * grouping's own server, that comes out Read when it is called.
 *
 * Their calls run on the owner's approval of the grouping, not at the
 * calling token's level: the owner wrote the programs, or read them in full
 * before agreeing, and what they return only decides a level and never
 * reaches an assistant. Pacing, the gate and the request log apply as to
 * any call (upstream.ts callServerTool; the log line is the run's, none
 * where there is no token). A failure of any kind is `null`: the caller
 * falls back to the tool's own level, and nothing of it is said.
 */

export type ScriptEnv = {
  ctx: VaultContext
  /** The token the call is for; none for the owner's own page saving a group. */
  tokenId?: string
  publicUrl: string
  signal?: AbortSignal
  /** What makes the upstream calls; replaced in tests. */
  executor?: PermissionExecutor
  /** What runs the programs; replaced in tests. */
  codeExecutor?: Executor
}

export type ScriptRunner = (
  grouping: Pick<Grouping, "serverId" | "calls" | "canonical" | "label">,
  which: "canonical" | "label",
  value: string,
  /**
   * What is left of the time the runs for one call share (#246): a run gets
   * the less of it and GROUP_SCRIPT_TIMEOUT_MS, and none once it is spent.
   */
  budget?: { timeoutMs: number },
) => Promise<string | null>

const NO_KEEPING = {
  text: async () => {
    throw new PcpError("state", "A group's program keeps nothing.")
  },
  bytes: async () => {
    throw new PcpError("state", "A group's program keeps nothing.")
  },
}

/** The runner for a request's scope (or none: the owner's page). */
export function scriptRunner(env: ScriptEnv): ScriptRunner {
  return async (grouping, which, value, budget) => {
    const timeoutMs = Math.min(
      GROUP_SCRIPT_TIMEOUT_MS,
      budget?.timeoutMs ?? GROUP_SCRIPT_TIMEOUT_MS,
    )

    if (timeoutMs <= 0) {
      return null
    }

    try {
      return await runScript(env, grouping, which, value, timeoutMs)
    } catch (error) {
      console.error("[tool-groups] a program failed", {
        error: error instanceof Error ? error.message : "unknown",
      })
      return null
    }
  }
}

async function runScript(
  env: ScriptEnv,
  grouping: Pick<Grouping, "serverId" | "calls" | "canonical" | "label">,
  which: "canonical" | "label",
  value: string,
  timeoutMs: number,
): Promise<string | null> {
  const row = await db().mcpServer.findFirst({
    where: { id: grouping.serverId, vaultId: env.ctx.vaultId },
  })

  if (!row) {
    return null
  }

  const server: OpenServer = openServer(env.ctx, row)
  const executor = env.executor ?? defaultExecutor
  let calls = 0
  const run = await runProgram(
    {
      ctx: env.ctx,
      publicUrl: env.publicUrl,
      ...(env.tokenId ? { tokenId: env.tokenId } : {}),
    },
    {
      code: grouping[which],
      input: JSON.stringify(value),
      label: "group",
    },
    {
      bare: true,
      timeoutMs,
      ...(env.signal ? { signal: env.signal } : {}),
      ...(env.codeExecutor ? { executor: env.codeExecutor } : {}),
      call: async ({ server: slug, tool, args, run: running }) => {
        const refuse = (error: string) => ({
          ok: false as const,
          refused: true,
          error,
        })

        if (slug !== server.slug || !grouping.calls.includes(tool)) {
          return refuse(
            `A group's program may call only the tools it lists, of ${server.slug}.`,
          )
        }

        if (++calls > MAX_GROUP_SCRIPT_CALLS) {
          return refuse(
            `A group's program makes at most ${MAX_GROUP_SCRIPT_CALLS} calls.`,
          )
        }

        if (!server.enabled || needsConnecting(server)) {
          return refuse(`${server.slug} is not available.`)
        }

        // Read when it is called, never a tool the owner has moved up since.
        if ((await toolTier(env.ctx, server.id, tool)) !== "read") {
          return refuse(
            `${server.slug}/${tool} is not a Read tool, so a group's program does not call it.`,
          )
        }

        const schema = await db()
          .mcpTool.findFirst({
            where: toolNameWhere(env.ctx, server.id, tool),
            select: TOOL_SCHEMA_SELECT,
          })
          .then((found) => found && openTool(env.ctx, found))
        const checked = await checkCallArguments(
          server,
          tool,
          schema?.inputSchema,
          args,
          { secretAt: () => false, target: `${server.slug}/${tool}` },
        )

        if (!checked.fits) {
          return refuse(
            `${server.slug}/${tool} does not take those arguments: ${checked.problems.join("; ").slice(0, 400)}`,
          )
        }

        try {
          const answer = await executor.callTool(
            env.ctx,
            server,
            tool,
            checked.args,
            {
              publicUrl: env.publicUrl,
              ...(env.tokenId ? { tokenId: env.tokenId } : {}),
              runId: running.runId,
              signal: running.signal,
              deadline: running.deadline,
            },
          )

          return await answerValue(answer, {}, NO_KEEPING, {
            max: MAX_GROUP_ANSWER_CHARS,
          })
        } catch (error) {
          return {
            ok: false as const,
            error:
              error instanceof PcpError ? error.message : "The call failed.",
          }
        }
      },
    },
  )

  if ("busy" in run || run.result.kind !== "done") {
    return null
  }

  let returned: unknown

  try {
    returned = JSON.parse(run.result.returned ?? "null")
  } catch {
    return null
  }

  if (typeof returned !== "string") {
    return null
  }

  if (which === "label") {
    return cleanLabel(returned)
  }

  // Exactly what the program returned: a value is never tidied here.
  const id = returned

  return id !== "" &&
    id.length <= MAX_GROUP_VALUE_CHARS &&
    !/[\r\n\t]/.test(id) &&
    hiddenCharacter(id) === null
    ? id
    : null
}
