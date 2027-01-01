import type { CallToolResult } from "@modelcontextprotocol/server"

import { isConnectResult } from "../connect"
import type { VaultContext } from "../context"
import { runProgram, type CallRun } from "../code/run"
import type { AnswerShape } from "../answers"
import { OWN_SERVER_ID, OWN_SERVER_SLUG } from "../program-tools"
import type { Executor } from "../code/types"
import { db } from "../db"
import { openWrapperSpec } from "../spec-rows"
import { openTool, TOOL_SCHEMA_SELECT, toolNameWhere } from "../tool-rows"
import { notFound, PcpError } from "../errors"
import { loadGatewayServers, type GatewayServer } from "../gateway-servers"
import {
  askCodeCall,
  runCodeCall,
  type GroupAsk,
  type CodeCallOutcome,
  type PermissionExecutor,
} from "../permissions"
import { markedReadOnly } from "../read-only"
import { noteRerun } from "../request-log"
import { toolTier } from "../tool-tiers"
import {
  RERUN_IN_CODE,
  endCall,
  endOfOutcome,
  endOfThrow,
  guardCall,
  noteBefore,
} from "../calls/guard"
import { resourceLimits } from "../resources/state"
import {
  effectLines,
  labelRun,
  newRunId,
  reasonLabel,
  stateLabel,
} from "../code/runs"
import type { CallOptions } from "../upstream"

import {
  browserServerIds,
  isFlowTool,
  readDefinition,
  type WrapperDefinition,
  type WrapperTool,
} from "./definition"
import { FLOW_RUN_TIMEOUT_MS, WRAPPER_RUN_TIMEOUT_MS } from "./limits"
import {
  allowsPart,
  findPlaceholders,
  type FoundPlaceholder,
  type SecretGrant,
} from "./placeholders"
import { typedPartsLabel } from "./secret-literals"
import {
  checkCallArguments,
  keptFilesOf,
  keptResultsOf,
} from "../call-arguments"
import { isStorageKind } from "../servers"
import {
  checkPaceRange,
  describeRange,
  paceWithin,
  type PaceRangeInput,
} from "../pacing/input"
import {
  browserPacingClass,
  PACE_KEY_OF,
  type PaceRange,
  type WrapperPace,
} from "../pacing/limits"
import {
  ok,
  passOn,
  toCallToolResult,
  withLead,
  type ToolErrorCode,
} from "../tools/outcome"
import {
  argumentsResult,
  familyError,
  textAnswer,
  withNotes,
  type Rename,
} from "../tools/family"
import { argumentsRefusal, validate } from "../tools/validate"
import { findServerBySlug, type OpenServer } from "../server-meta"
import {
  decideCallFolders,
  folderRefusal,
  passCovers,
  type FolderPass,
} from "../storage/folder-levels"
import { askArguments, groupAskOf } from "../tool-groups/ask"
import { decideLevel } from "../tool-groups/decide"
import { scriptRunner } from "../tool-groups/run"
import { groupingFor } from "../tool-groups/token"
import { featureOn } from "../edition"
import { familyNotInEdition } from "../tools/family"
import { currentToolName } from "../voice/device/names"

/**
 * A call to a wrapper's tool: its program, run as run_code's are (one
 * QuickJS instance, the bridge in code/run.ts), with the caller's arguments
 * as `args`. What the program may call is narrower than what the token may:
 *
 * - only the tools the owner approved for this wrapper tool (`calls`), and
 *   never a wrapper's, so wrappers do not nest;
 * - at the calling token's own levels (`callLevels` "token", what a wrapper
 *   is unless it says otherwise): a blocked tool is refused, and one that
 *   asks runs only in a call the owner allowed with its arguments in front
 *   of them (`approved`), never otherwise. With `callLevels` "approved" the
 *   owner's approval of the wrapper is the level: the listed calls run
 *   whatever the token's own levels for them are, and the token needs only a
 *   level for the wrapper's tool;
 * - a secret only as {"$secret": name}, where a binding the owner approved
 *   names that tool and argument; the value is put in by upstream.ts and
 *   taken out of the answer before the program sees it.
 */

export type WrapperEnv = {
  ctx: VaultContext
  tokenId: string
  publicUrl: string
  /** The token's servers; null for every server in the vault. */
  serverIds: string[] | null
  /**
   * The owner allowed this very call to the wrapper's tool on PCP's page:
   * the tools it calls that would ask run in this run, as often as the
   * program calls them (up to MAX_CALLS_PER_RUN in all), never asked again.
   */
  approved: boolean
  /**
   * The call was let through by the owner's answer to another request (a
   * settled one), not by their reading this call: a call inside it that a
   * group makes ask still asks (#232).
   */
  settled?: boolean
  /**
   * The store folders and kept files the owner allowed once for this call
   * of the wrapper's tool (#238): its inner calls reach those, and nothing
   * else that asks, without asking again.
   */
  folderPass?: FolderPass
  /** The token's servers and levels, when the caller has them already. */
  servers?: GatewayServer[]
  signal?: AbortSignal
  /** What runs the programs; replaced in tests. */
  codeExecutor?: Executor
  /**
   * One call of PCP's own tool (pcp/<tool>, program-tools.ts) a program
   * makes, run as the token's own call of it (gateway.ts ownProgramCall).
   * Absent where there is no token's request: a wrapper's call the owner
   * allowed on PCP's page.
   */
  ownCall?: (
    name: string,
    args: Record<string, unknown>,
    options: {
      rerun: boolean
      run?: CallRun
      lookedUp?: (readOnly: boolean) => void
      shape: AnswerShape
    },
  ) => Promise<CodeCallOutcome>
}

/**
 * The executor a gateway call or an allowed request runs with: a wrapper's
 * tool runs its program, whose calls go to `base`, which runs no wrapper.
 */
export function withWrappers(
  base: PermissionExecutor,
  env: WrapperEnv,
): PermissionExecutor {
  return {
    ...base,
    callTool: (ctx, server, toolName, args, options) =>
      server.kind === "wrapper"
        ? callWrapperTool(env, base, server, toolName, args, options)
        : base.callTool(ctx, server, toolName, args, options),
  }
}

/** The servers a token reaches, for a request the owner answered. */
export async function tokenServerIds(
  ctx: VaultContext,
  tokenId: string,
): Promise<string[] | null> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    select: { allowAllServers: true, servers: { select: { serverId: true } } },
  })

  if (!token) {
    throw notFound("That token")
  }

  return token.allowAllServers
    ? null
    : token.servers.map((link) => link.serverId)
}

/** What a run of a wrapper's tool came to, as the one mapping writes it. */
function failed(
  message: string,
  code: ToolErrorCode = "state",
): CallToolResult {
  return familyError(message, code)
}

/**
 * The note in front of a wrapper's answer, or the refusal of its call, when
 * its program calls a tool with an old argument name: what to change, and
 * with what.
 */
export function renameFix(
  wrapper: string,
  tool: string,
  target: string,
  { from, to, retired }: Rename,
): string {
  const old = from.split(".").at(-1) ?? from

  return `The wrapper ${wrapper}'s tool ${tool} calls ${target} with ${from}, which ${retired ? "is now" : "was renamed to"} ${to}${retired ? "" : " (it works until the next release)"}: fix it with update_wrapper (edit tool ${tool}'s program: replace \`${old}\` with \`${to}\`).`
}

/**
 * How long one run of a wrapper's tool may take: a browser flow's longer,
 * as pages and the browser's pacing take their time.
 */
export function wrapperRunTimeout(flow: boolean): number {
  return flow ? FLOW_RUN_TIMEOUT_MS : WRAPPER_RUN_TIMEOUT_MS
}

async function callWrapperTool(
  env: WrapperEnv,
  base: PermissionExecutor,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    runId: parentRunId,
    onRun,
    deadline,
  }: Pick<CallOptions, "runId" | "onRun" | "deadline"> = {},
): Promise<CallToolResult> {
  const spec = await db().wrapperSpec.findUnique({
    where: { serverId: server.id },
  })

  if (!spec) {
    throw new PcpError("state", `${server.name} has no definition.`)
  }

  const definition = readDefinition(openWrapperSpec(env.ctx, spec).definition)
  const tool = definition.tools.find((entry) => entry.name === toolName)

  if (!tool) {
    throw notFound(`${server.slug}/${toolName}`)
  }

  // The arguments against the tool's inputSchema, by the one validator,
  // before its program runs or anything is asked.
  const problems = validate(tool.inputSchema, args)

  if (problems.length > 0) {
    return argumentsResult(`${server.slug}/${toolName}`, problems)
  }

  const servers =
    definition.callLevels === "approved"
      ? []
      : (env.servers ?? (await loadGatewayServers(env)))
  const label = `${server.slug}/${toolName}`
  const flow = isFlowTool(tool, await browserServerIds(env.ctx))

  if (flow && !featureOn("browser")) {
    return familyNotInEdition("browser")
  }

  // Its own run, in a QuickJS instance of its own; a run_code program that
  // called it is told its id for its trace, and this run's answer names
  // that one back.
  const runId = newRunId()
  // Named for the browser's list of tabs: the run that opened each.
  labelRun(runId, label)
  /** What the run's calls noted: an old argument name a program used. */
  const notes: string[] = []
  onRun?.(runId)
  const run = await runProgram(
    env,
    { code: tool.program, input: JSON.stringify(args), label: "wrapper" },
    {
      call: (input) =>
        innerCall(env, base, servers, tool, input, definition, {
          wrapper: server.slug,
          notes,
        }),
      ...(env.signal ? { signal: env.signal } : {}),
      ...(env.codeExecutor ? { executor: env.codeExecutor } : {}),
      timeoutMs: wrapperRunTimeout(flow),
      runId,
      // pcp.call's pace option, held to the wrapper's own pace (innerCall).
      takesPace: true,
      // Called from a run (run_code's), its calls wait under pacing no
      // longer than that run lasts. A call straight from a request or the
      // owner's answer gives the wrapper its own limit.
      ...(parentRunId && deadline !== undefined ? { deadline } : {}),
    },
  )

  if ("busy" in run) {
    return failed(run.busy)
  }

  return withNotes(finished(run, { label, tool, parentRunId }), [
    ...new Set(notes),
  ])
}

/** A run of a wrapper's tool, done, as its answer. */
function finished(
  run: Extract<Awaited<ReturnType<typeof runProgram>>, { result: unknown }>,
  {
    label,
    tool,
    parentRunId,
  }: { label: string; tool: WrapperTool; parentRunId: string | undefined },
): CallToolResult {
  const { result, stop } = run
  /** What every answer but a plain success says of the run. */
  const report = [
    `Run ${run.id}${parentRunId ? ` (called from run ${parentRunId})` : ""}: ${stateLabel(run.state)}.${run.reason ? ` Exit reason: ${reasonLabel(run.reason)}.` : ""}`,
    ...effectLines(run.trace),
  ]

  if (result.kind === "stopped" && stop) {
    return toCallToolResult(
      withLead(
        [
          isConnectResult(stop.result)
            ? `${label} calls ${stop.at}, which the owner has to connect first; nothing after that call ran. On the owner's next message, whatever it says, call check_server as below; once it is connected, call ${label} again.`
            : `${label} calls ${stop.at}, which needs the owner first; nothing after that call ran. On the owner's next message, whatever it says, call check_permission with the id below; once they allowed it, call ${label} again.`,
          ...report,
        ].join("\n\n"),
        passOn(stop.result),
      ),
    )
  }

  if (result.kind === "done") {
    if (result.returned === null) {
      return tool.outputSchema
        ? failed(
            [
              `${label} returned nothing, but its outputSchema describes an answer.`,
              ...report,
            ].join("\n\n"),
          )
        : textAnswer(`${label} finished and returned nothing.`)
    }

    let value: unknown

    try {
      value = JSON.parse(result.returned)
    } catch {
      value = result.returned
    }

    if (!tool.outputSchema) {
      return textAnswer(typeof value === "string" ? value : result.returned)
    }

    // What it says it answers, checked by the one validator, as strictly
    // as arguments are; then passed on as structuredContent.
    const mismatch = validate(tool.outputSchema, value, {
      schemaName: "outputSchema",
      whole: "The answer",
      arguments: false,
      handles: false,
    })

    if (mismatch.length > 0) {
      return failed(
        [
          [
            `${label} returned something its outputSchema does not allow:`,
            ...mismatch.map((problem) => `- ${problem}`),
          ].join("\n"),
          ...report,
        ].join("\n\n"),
      )
    }

    return toCallToolResult(ok(value), { structured: true })
  }

  const printed = result.output.trim()

  return failed(
    [
      `${label} failed: ${result.kind === "error" ? result.message : "it was stopped."}`,
      ...(printed ? [`It printed:\n${printed.slice(0, 4_000)}`] : []),
      ...report,
    ].join("\n\n"),
  )
}

/**
 * The first placeholder in a call's arguments that no binding the owner
 * approved names, by its place, name and part, with the binding there for
 * another part when there is one. A malformed one is left for upstream.ts
 * to refuse in its own words.
 */
function unboundSecret(
  args: Record<string, unknown>,
  grant: SecretGrant,
): {
  placeholder: FoundPlaceholder
  /** What the binding at that place lets through, when it lacks this part. */
  allowed?: SecretGrant[number]["parts"]
} | null {
  let found: FoundPlaceholder[]

  try {
    found = findPlaceholders(args)
  } catch {
    return null
  }

  for (const placeholder of found) {
    const there = grant.filter(
      (binding) =>
        binding.pointer === placeholder.pointer &&
        binding.name === placeholder.name,
    )

    if (there.some((binding) => allowsPart(binding, placeholder.part))) {
      continue
    }

    return there.length > 0
      ? {
          placeholder,
          allowed: there.flatMap((binding) => binding.parts ?? []),
        }
      : { placeholder }
  }

  return null
}

/**
 * The refusal of a call whose secret has no place the owner approved: the
 * exact place to add with update_wrapper, which asks the owner. For the
 * browser's type, also that a name written as it is in the program is found
 * when the wrapper is changed (definition.ts), for a secret PCP holds.
 */
export function unboundSecretFix({
  wrapper,
  tool,
  target,
  browser,
  placeholder,
  allowed,
}: {
  wrapper: string
  tool: string
  target: string
  browser: boolean
  placeholder: FoundPlaceholder
  /** The parts a place found in the program lets through, lacking this one. */
  allowed?: Array<"username" | "password">
}): string {
  const entry = JSON.stringify({
    secret: placeholder.name,
    tool: target,
    argument: placeholder.pointer || "/",
  })

  if (allowed) {
    const literal = JSON.stringify({
      $secret: placeholder.name,
      ...(placeholder.part === "username" ? { part: "username" } : {}),
    }).replace(/":/g, '": ')

    return [
      `The owner allowed only ${typedPartsLabel(allowed).replace(/^its /, "the ")} of the secret "${placeholder.name}" in ${target} at ${placeholder.pointer || "/"} for the wrapper ${wrapper}, as its programs name it; its tool ${tool} typed ${placeholder.part === "username" ? "its login name" : "its password"} there, so the call was not made.`,
      `Fix it with update_wrapper: write ${literal} in the program as it is, so PCP finds that part too, or add ${entry} to secrets (the whole list, so keep the places get_wrapper shows). The owner sees it and decides.`,
    ].join(" ")
  }

  return [
    `The owner has not allowed the secret "${placeholder.name}" in ${target} at ${placeholder.pointer || "/"} for the wrapper ${wrapper}, so its tool ${tool}'s call was not made.`,
    `Fix it with update_wrapper: add ${entry} to secrets (the whole list, so keep the places get_wrapper shows). The owner sees it and decides; a secret PCP does not hold yet they type in then.`,
    ...(browser
      ? [
          `A secret the program types into pages with its name written as it is, {"$secret": "${placeholder.name}"}, needs no entry once PCP holds it: any update_wrapper finds it in the program and shows it to the owner. Typing it still asks the owner at a site the secret is not bound to.`,
        ]
      : []),
  ].join(" ")
}

/** One call a wrapper tool's program makes. */
async function innerCall(
  env: WrapperEnv,
  base: PermissionExecutor,
  servers: GatewayServer[],
  tool: WrapperTool,
  {
    server: slug,
    tool: called,
    args,
    run,
    lookedUp,
    pace: asked,
    rerun,
    ...shape
  }: Parameters<Parameters<typeof runProgram>[2]["call"]>[0],
  definition: Pick<WrapperDefinition, "secrets" | "callLevels" | "pace">,
  { wrapper, notes }: { wrapper: string; notes: string[] },
): Promise<CodeCallOutcome> {
  // pcp/<tool>: one of PCP's own tools, declared in the wrapper's calls,
  // and run only where the calling token can call it itself (ownCall,
  // gateway.ts ownProgramCall; never by the wrapper's approval alone).
  if (
    slug === OWN_SERVER_SLUG &&
    tool.calls.some(
      (call) => call.serverId === OWN_SERVER_ID && call.tool === called,
    )
  ) {
    if (!env.ownCall) {
      return {
        ok: false,
        refused: true,
        error: `${tool.name} calls pcp/${called}, which runs only in a call the assistant makes: this one was allowed on PCP's page, so call the wrapper's tool again from the assistant.`,
      }
    }

    return env.ownCall(called, args, {
      rerun: rerun === true,
      ...(run ? { run } : {}),
      ...(lookedUp ? { lookedUp } : {}),
      shape,
    })
  }

  // On the owner's approval the calls are the wrapper's own: any enabled
  // server of the vault, whether or not this token reaches it.
  const onApproval = definition.callLevels === "approved"
  const target: OpenServer | undefined = onApproval
    ? ((await findServerBySlug(env.ctx, slug)) ?? undefined)
    : servers.find((entry) => entry.slug === slug)
  // Both sides may have a renamed tool's old name, for one release.
  const kind = target?.kind ?? ""
  const name = currentToolName(kind, called)
  const declared =
    target &&
    tool.calls.some(
      (call) =>
        call.serverId === target.id &&
        currentToolName(kind, call.tool) === name,
    )

  if (!target || !declared || target.kind === "wrapper") {
    return {
      ok: false,
      refused: true,
      error: `${tool.name} may call only the tools the owner approved for it, and ${slug}/${name} is not one of them.`,
    }
  }

  if (onApproval) {
    if (!target.enabled) {
      return {
        ok: false,
        refused: true,
        error: `${slug} is switched off in PCP, so ${tool.name} cannot call ${slug}/${name}.`,
      }
    }
  } else {
    const entry = (target as GatewayServer).tools.find(
      (found) => found.name === name,
    )
    const level = entry?.access

    if (level === undefined || level === "blocked") {
      return {
        ok: false,
        refused: true,
        error: `${slug}/${name} is blocked for this token, so ${tool.name} cannot call it.`,
      }
    }

    // A tool with groups is asked about by its call below (#232).
    if (level === "ask" && !env.approved && !entry?.grouping?.levels.size) {
      return {
        ok: false,
        refused: true,
        error: `${slug}/${name} asks the owner first for this token. Call the wrapper's tool again: it asks the owner for the whole call.`,
      }
    }
  }

  const secrets: SecretGrant = definition.secrets.flatMap((binding) =>
    binding.serverId === target.id &&
    binding.tool === name &&
    binding.secretId !== null
      ? [
          {
            pointer: binding.argument,
            name: binding.secret,
            secretId: binding.secretId,
            template: binding.template,
            url: binding.url,
            ...(binding.parts ? { parts: binding.parts } : {}),
          },
        ]
      : [],
  )

  // The one check of a call's arguments, before it runs or asks. A secret
  // passes it wherever a string may go: whether a binding the owner
  // approved puts it there is upstream.ts's to say, in its own words. A
  // program that uses an old argument name is told how to change it, in
  // the wrapper's answer while the name still works, and in the refusal
  // once it does not.
  const row = await db()
    .mcpTool.findFirst({
      where: toolNameWhere(env.ctx, target.id, name),
      select: TOOL_SCHEMA_SELECT,
    })
    .then((found) => found && openTool(env.ctx, found))
  // Its tier decides whether a placeholder for a kept value is refused in
  // its arguments (#206), and what the duplicate guard watches.
  const tier = await toolTier(env.ctx, target.id, name)
  // A placeholder for one of the token's kept values may ask the owner to
  // put it back in this call (#208), as the program's own request: not in
  // a run the owner allowed (they saw the wrapper's arguments, not these),
  // not to a store, and not beside a secret, since the call they allow
  // runs on its own, without the wrapper's bindings.
  const restorable =
    !env.approved &&
    !isStorageKind(target.kind) &&
    findPlaceholders(args).length === 0
  const checked = await checkCallArguments(
    target,
    name,
    row?.inputSchema,
    args,
    {
      secretAt: () => true,
      writes: tier !== "read",
      target: `${slug}/${name}`,
      files: keptFilesOf(env.ctx, env.tokenId),
      ...(restorable ? { kept: keptResultsOf(env.ctx, env.tokenId) } : {}),
    },
  )
  const fixes = checked.renames.map((rename) =>
    renameFix(wrapper, tool.name, `${slug}/${name}`, rename),
  )

  if (!checked.fits && checked.placeholder) {
    return { ok: false, refused: true, error: checked.placeholder }
  }

  if (!checked.fits) {
    return {
      ok: false,
      refused: true,
      error: [
        argumentsRefusal(`${slug}/${name}`, checked.problems, {
          hint: checked.hint,
        }),
        fixes.length > 0
          ? fixes.join("\n")
          : `The wrapper ${wrapper}'s tool ${tool.name} needs migrating: fix it with update_wrapper (edit tool ${tool.name}'s program so this call fits ${slug}/${name}'s inputSchema, which search with its ref gives). The wrapper ${wrapper}'s tool ${tool.name} built these arguments from its own, so a value that does not fit may be one the caller handed ${tool.name} as it is.`,
      ].join("\n\n"),
    }
  }

  const paced = callPace(
    target,
    name,
    checked.args,
    definition.pace,
    asked,
    `${slug}/${name}`,
    tool.name,
  )

  if ("refused" in paced) {
    return { ok: false, refused: true, error: paced.refused }
  }

  if (name !== called) {
    notes.push(
      `The wrapper ${wrapper}'s tool ${tool.name} calls ${slug}/${called}, which was renamed to ${slug}/${name}: change the name in its program and its calls with update_wrapper.`,
    )
  }

  notes.push(
    ...fixes,
    ...(checked.dropped ?? []).map(
      (gone) =>
        `The wrapper ${wrapper}'s tool ${tool.name} calls ${slug}/${name} with ${gone}, which was removed and does nothing (it is refused from the next release): fix it with update_wrapper (edit tool ${tool.name}'s program: leave ${gone} out).`,
    ),
  )

  // A secret the owner has not allowed here is refused before anything is
  // sent or asked, saying what to propose (upstream.ts refuses it again).
  const unbound = unboundSecret(checked.args, secrets)

  if (unbound) {
    return {
      ok: false,
      refused: true,
      error: unboundSecretFix({
        wrapper,
        tool: tool.name,
        target: `${slug}/${name}`,
        browser: target.kind === "browser" && name === "type",
        ...unbound,
      }),
    }
  }

  // A target tool with groups (#232) gets the level a direct call by this
  // token would, whichever way the wrapper's calls are leveled: a blocked
  // one is refused, and one that asks stops the run with the owner's
  // request for that call, unless the owner allowed the wrapper's call
  // itself on PCP's page (which covers an ask, never a block).
  const grouped = onApproval
    ? await groupingFor(env.ctx, env.tokenId, target.id, name)
    : (() => {
        const entry = (target as GatewayServer).tools.find(
          (found) => found.name === name,
        )

        return entry?.grouping
          ? { grouping: entry.grouping, base: entry.access }
          : null
      })()
  // A grouping no group has a level for is inert, as in the gateway,
  // unless it is per value (decide.ts).
  const inert =
    grouped !== null &&
    grouped.grouping.levels.size === 0 &&
    grouped.grouping.perValue !== true
  let groupAsk: GroupAsk | undefined

  if (grouped && !inert) {
    const run = scriptRunner({
      ctx: env.ctx,
      tokenId: env.tokenId,
      publicUrl: env.publicUrl,
      executor: base,
      ...(env.signal ? { signal: env.signal } : {}),
      ...(env.codeExecutor ? { codeExecutor: env.codeExecutor } : {}),
    })
    const decided = await decideLevel({
      grouping: grouped.grouping,
      args: checked.args,
      base: grouped.base,
      run,
    })

    if (decided.access === "blocked") {
      return {
        ok: false,
        refused: true,
        error: `${slug}/${name} is blocked for this token for this call, so ${tool.name} cannot make it.`,
      }
    }

    if (decided.access === "ask" && (!env.approved || env.settled)) {
      // As the gateway's request would carry it (tool-groups/ask.ts); the
      // tool's own ask stops the run here too.
      groupAsk = (await groupAskOf(grouped.grouping, decided, run)) ?? {
        groups: [],
        canonical: decided.canonical ?? "",
        label: null,
        ...askArguments(grouped.grouping),
      }
    }
  }

  const innerAsks = groupAsk !== undefined
  lookedUp?.(await markedReadOnly(env.ctx, target.id, name))
  const sent =
    target.kind === "browser" && name === "tabs"
      ? clampTabPace(checked.args, definition.pace)
      : checked.args
  const restoring = (checked.restore ?? []).length > 0
  // The store folders it reaches or hands files on from (#238), whichever
  // way the wrapper's calls are leveled: blocked refuses, and one that asks
  // stops the run with the owner's request for this call, unless the owner
  // allowed exactly those for the wrapper's call (a run they approved
  // covers what they were shown, never more).
  const folders = await decideCallFolders(
    env.ctx,
    env.tokenId,
    { id: target.id, name: target.name, kind: target.kind },
    name,
    sent,
    checked.restore ?? [],
  )

  if (folders.access === "blocked") {
    return { ok: false, refused: true, error: folderRefusal(folders, sent) }
  }

  const folderAsks =
    folders.access === "ask" && !passCovers(env.folderPass, folders)
  const asking = restoring || innerAsks || folderAsks

  // The same Write or Destructive call the token made a little while ago,
  // through this wrapper or any other way, is not made twice
  // (calls/guard.ts); a call the owner allowed on PCP's page is theirs.
  const guarded = env.approved
    ? { ticket: null, warning: null }
    : await guardCall(
        env,
        {
          server: target,
          tool: name,
          tier,
        },
        sent,
        { rerun: rerun === true, asking, again: RERUN_IN_CODE },
      )

  if ("duplicate" in guarded) {
    return {
      ok: false,
      refused: true,
      error: guarded.duplicate,
      code: "duplicate_call",
    }
  }

  if (guarded.warning) {
    notes.push(guarded.warning)
  }

  if (rerun === true && guarded.ticket) {
    noteRerun()
  }

  const before = noteBefore()

  // Kept values to put back: the owner is asked about this call, and the
  // run stops there; called again once they allowed it, the same call is
  // answered with what it did (#208).
  if (asking) {
    try {
      const outcome = await askCodeCall(env, {
        kind: "call",
        server: target,
        tool: { name },
        args: sent,
        ...(restoring ? { restoreKept: true } : {}),
        ...(groupAsk &&
        (groupAsk.groups.length > 0 || groupAsk.unreadable || groupAsk.perValue)
          ? { group: groupAsk }
          : {}),
        ...(folderAsks ? { folder: { places: folders.places } } : {}),
        ...shape,
      })
      const end = endOfOutcome(outcome, before)
      await endCall(
        guarded.ticket,
        end.status === "asked" ? end : { status: "nothing" },
      )
      return outcome
    } catch (error) {
      await endCall(guarded.ticket, { status: "nothing" })
      throw error
    }
  }

  try {
    const outcome = await runCodeCall(env.ctx, target, name, sent, {
      publicUrl: env.publicUrl,
      tokenId: env.tokenId,
      max: resourceLimits().answerChars,
      executor: base,
      run: paced.pace && run ? { ...run, pace: paced.pace } : run,
      // Always handed on, empty or not: a wrapper's call carries a secret
      // only where a binding says so, the browser's type included
      // (upstream.ts).
      secrets,
      ...(env.folderPass ? { folderPass: env.folderPass } : {}),
      ...shape,
    })
    await endCall(guarded.ticket, endOfOutcome(outcome, before))
    return outcome
  } catch (error) {
    await endCall(guarded.ticket, endOfThrow(error))
    throw error
  }
}

/**
 * The pace a wrapper's browser call goes at (lib/core/pacing/): the one the
 * program picked for it (pcp.call's pace), which must sit within the
 * wrapper's own for the tool, or for its kind of action; else the
 * wrapper's own; else none, and the browser follows the owner's. A pace
 * on any other server's call is refused: only the browser is paced per
 * action.
 */
export function callPace(
  target: Pick<OpenServer, "kind">,
  toolName: string,
  args: Record<string, unknown>,
  declared: WrapperPace | undefined,
  asked: PaceRangeInput | undefined,
  label: string,
  wrapperTool: string,
): { pace: PaceRange | null } | { refused: string } {
  if (target.kind !== "browser") {
    return asked
      ? {
          refused: `pcp.call's pace is for the browser's calls; ${label} is not paced per action.`,
        }
      : { pace: null }
  }

  const pacingClass = browserPacingClass(toolName, args)
  const own =
    declared?.tools?.[toolName] ??
    (pacingClass ? declared?.[PACE_KEY_OF[pacingClass]] : undefined) ??
    null

  if (!asked) {
    return { pace: own }
  }

  if (!own) {
    return {
      refused: `${wrapperTool}'s wrapper declares no pace for ${label}, so its program cannot pick one: the wrapper's pace (update_wrapper's pace) says what its browser calls may go at.`,
    }
  }

  let range: PaceRange

  try {
    range = checkPaceRange(
      { minMs: asked.min_ms, maxMs: asked.max_ms },
      `the pace for ${label}`,
    )
  } catch (error) {
    if (error instanceof PcpError) return { refused: error.message }
    throw error
  }

  return paceWithin(range, own)
    ? { pace: range }
    : {
        refused: `The pace for ${label} goes outside the one its wrapper declares for it (${describeRange(own)}): pick one within it, or change the wrapper's pace with update_wrapper.`,
      }
}

/**
 * A tab's pace a wrapper's program sets (browser tabs, action pace), held
 * within the wrapper's own pace for each kind it declares: a flow never
 * makes a tab go faster or slower than the owner approved for it. A kind
 * it declares no pace for is left to the owner's bounds (the browser asks
 * past them).
 */
export function clampTabPace(
  args: Record<string, unknown>,
  declared: WrapperPace | undefined,
): Record<string, unknown> {
  const pace = args.pace as
    Record<string, { min_ms: number; max_ms: number } | undefined> | undefined

  if (args.action !== "pace" || !pace || !declared) {
    return args
  }

  const held: Record<string, { min_ms: number; max_ms: number }> = {}

  for (const [key, range] of Object.entries(pace)) {
    if (!range) continue
    const own = declared[key as "actions" | "navigations"]
    const within = (ms: number) =>
      own ? Math.min(Math.max(ms, own.minMs), own.maxMs) : ms
    held[key] = { min_ms: within(range.min_ms), max_ms: within(range.max_ms) }
  }

  return { ...args, pace: held }
}
