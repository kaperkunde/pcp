import { keptText } from "@kaperkunde/mcp"

import { tabHint, tabProblem } from "./browser/call"
import { browserToolSpec } from "./browser/tools"
import { calendarToolSpec } from "./caldav/tools"
import type { VaultContext } from "./context"
import { mailTool } from "./mail/tools"
import {
  MAX_RESTORED_VALUES,
  placeholdersIn,
  placeholderRefusal,
} from "./masked-placeholders"
import {
  isCalendarKind,
  isDeviceKind,
  isMailKind,
  isServiceKind,
  isSshKind,
  isStorageKind,
  isLogKind,
  isSupportKind,
  isVoiceKind,
} from "./servers"
import { serviceTool } from "./services/tools"
import { runCommandTool, RUN_COMMAND } from "./ssh/tools"
import { storageTool } from "./storage/tools"
import { applyAliases } from "./tools/define"
import { withoutDropped } from "./tools/dropped"
import type { InnerTool, Rename } from "./tools/family"
import { answerHint } from "./tools/answer-hint"
import { handlesAtPaths, PATH_HINT, pathProblem } from "./tools/path-arguments"
import { validate } from "./tools/validate"
import type { OpenServer } from "./server-meta"
import { describeResults } from "./tool-results"
import { deviceTool } from "./voice/device/catalogue"
import { logTool } from "./log-server/tools"
import { supportTool } from "./support/tools"
import { voiceSettingsTool } from "./voice/settings-tools"

/**
 * The one check of a call's arguments before anything runs or the owner is
 * asked, for every way a call reaches a tool: execute_<tier>,
 * run_<tier>'s pcp.call, a wrapper's program and a
 * browser flow (wrappers/run.ts). A tool of PCP's own families (the
 * browser, mail and calendar accounts, SSH servers, services, storage
 * roots, the owner's phone) is checked by
 * its definition (tools/family.ts): old argument names renamed, its rules,
 * what only zod can say. Any other tool (an MCP server's, an API
 * endpoint's, a wrapper's) against the inputSchema its catalogue row
 * holds, by the same validator (tools/validate.ts). First of all, a Write
 * or Destructive tool's arguments that hold a placeholder PCP showed in
 * place of a kept value ([kept: …], [secret: …]) are refused (#206),
 * unless each is a [kept: <id>] for a live kept result of the calling
 * token (`kept`): then they are checked as they are and the call asks the
 * owner, who may allow it once with the values put back (`restore`, #208).
 */

/**
 * Which of these result ids the calling token has live (kept, not
 * expired, its own): another token's, an expired one and an unknown id
 * are not. No content is read.
 */
export type KeptResultsOf = (ids: string[]) => Promise<string[]>

/** The token's own live kept results among `ids`, for `kept` below. */
export function keptResultsOf(
  ctx: VaultContext,
  tokenId: string,
): KeptResultsOf {
  return async (ids) =>
    (await describeResults(ctx, tokenId, ids)).flatMap((info) =>
      info.found ? [info.id] : [],
    )
}

/** Which of these result ids are files (bytes) the token has kept. */
export function keptFilesOf(ctx: VaultContext, tokenId: string): KeptResultsOf {
  return async (ids) =>
    (await describeResults(ctx, tokenId, ids)).flatMap((info) =>
      info.found && info.kind === "bytes" ? [info.id] : [],
    )
}

/**
 * What the placeholders in a Write or Destructive call's arguments come
 * to: null when there are none; `restore`, the kept results to put back
 * with the owner's yes, when every one is a [kept: <id>] in a value for a
 * live kept result of the token (and `kept` is given: the caller may ask
 * the owner about this call); otherwise the refusal (#206, #208).
 */
export async function placeholderCheck(
  args: unknown,
  { target, kept }: { target: string; kept?: KeptResultsOf },
): Promise<{ refusal: string } | { restore: string[] } | null> {
  const found = placeholdersIn(args)

  if (!found.other && found.kept.length === 0) {
    return null
  }

  if (found.other) {
    return { refusal: placeholderRefusal(target, found.other) }
  }

  const live =
    kept && found.kept.length <= MAX_RESTORED_VALUES
      ? new Set(await kept(found.kept))
      : new Set<string>()
  const missing = found.kept.find((id) => !live.has(id))

  return missing === undefined
    ? { restore: found.kept }
    : { refusal: placeholderRefusal(target, keptText(missing)) }
}

export type CallArgumentCheck =
  | {
      fits: true
      /** The arguments with old names renamed, handles left in place. */
      args: Record<string, unknown>
      /** "x was renamed to y; use y." for each old name used. */
      notes: string[]
      renames: Rename[]
      /** Arguments the tool no longer takes, left out (tools/dropped.ts). */
      dropped?: string[]
      /**
       * The kept results whose [kept: <id>] placeholders the arguments
       * hold, for the owner to allow putting back (#208): the call asks
       * them, whatever the token's level. Absent when there are none.
       */
      restore?: string[]
    }
  | {
      fits: false
      problems: string[]
      notes: string[]
      renames: Rename[]
      /** What the family adds to the refusal (the browser's tabs). */
      hint?: string
      /**
       * The whole refusal of a Write or Destructive call whose arguments
       * hold a placeholder PCP showed in place of a kept value
       * (masked-placeholders.ts, #206): said as it is, with no schema.
       */
      placeholder?: string
    }

/** A family's tool by its server's kind and its name; undefined for others. */
export function familyTool(
  server: Pick<OpenServer, "kind">,
  toolName: string,
): InnerTool | undefined {
  if (server.kind === "browser") {
    return browserToolSpec(toolName)
  }

  if (isMailKind(server.kind)) {
    return mailTool(server.kind, toolName)
  }

  if (isCalendarKind(server.kind)) {
    return calendarToolSpec(toolName)
  }

  if (isSshKind(server.kind)) {
    return toolName === RUN_COMMAND ? runCommandTool() : undefined
  }

  if (isServiceKind(server.kind)) {
    return serviceTool(toolName)
  }

  if (isStorageKind(server.kind)) {
    return storageTool(toolName)
  }

  if (isDeviceKind(server.kind)) {
    return deviceTool(toolName)
  }

  if (isVoiceKind(server.kind)) {
    return voiceSettingsTool(toolName)
  }

  if (isSupportKind(server.kind)) {
    return supportTool(toolName)
  }

  if (isLogKind(server.kind)) {
    return logTool(toolName)
  }

  return undefined
}

export async function checkCallArguments(
  server: Pick<OpenServer, "kind">,
  toolName: string,
  /** The catalogue row's inputSchema, as JSON text. */
  storedSchema: string | null | undefined,
  args: Record<string, unknown>,
  {
    secretAt,
    tabs,
    writes = false,
    target = toolName,
    kept,
    files,
  }: {
    /** Where, by JSON Pointer, {"$secret": name} may stand for a string. */
    secretAt?: (pointer: string) => boolean
    /**
     * The tool is Write or Destructive (tool-tiers.ts effectiveTier): its
     * arguments may not hold a placeholder for a kept value (#206).
     */
    writes?: boolean
    /** The tool as a refusal names it (server/tool). */
    target?: string
    /**
     * The calling token's live kept results, where this call may ask the
     * owner to put their values back (#208); left out, every placeholder
     * is refused.
     */
    kept?: KeptResultsOf
    /**
     * The calling token's kept files: one given to an MCP server's path
     * argument is refused (tools/path-arguments.ts).
     */
    files?: KeptResultsOf
    /** Whose tabs a browser refusal about the tab lists. */
    tabs?: {
      ctx: Pick<VaultContext, "vaultId">
      tokenId: string
      publicUrl: string
    }
  } = {},
): Promise<CallArgumentCheck> {
  const placeholder = writes
    ? await placeholderCheck(args, { target, ...(kept ? { kept } : {}) })
    : null

  if (placeholder && "refusal" in placeholder) {
    return {
      fits: false,
      problems: [placeholder.refusal],
      notes: [],
      renames: [],
      placeholder: placeholder.refusal,
    }
  }

  const checked = await checkShape(server, toolName, storedSchema, args, {
    ...(secretAt ? { secretAt } : {}),
    ...(tabs ? { tabs } : {}),
    ...(files ? { files } : {}),
  })

  return checked.fits && placeholder
    ? { ...checked, restore: placeholder.restore }
    : checked
}

/** The arguments against the tool's family definition or inputSchema. */
async function checkShape(
  server: Pick<OpenServer, "kind">,
  toolName: string,
  storedSchema: string | null | undefined,
  args: Record<string, unknown>,
  {
    secretAt,
    tabs,
    files,
  }: {
    secretAt?: (pointer: string) => boolean
    files?: KeptResultsOf
    tabs?: {
      ctx: Pick<VaultContext, "vaultId">
      tokenId: string
      publicUrl: string
    }
  },
): Promise<CallArgumentCheck> {
  const tool = familyTool(server, toolName)

  if (tool) {
    const sent = { ...args }
    const checked = tool.check(sent, secretAt ? { secretAt } : {})

    if (checked.fits) {
      return {
        fits: true,
        // As sent, renamed: a handle stays a handle until upstream.ts.
        args: renamedArgs(
          withoutDropped(sent, tool.dropped).args,
          checked.renames,
        ),
        notes: checked.notes,
        renames: checked.renames,
        ...(checked.dropped ? { dropped: checked.dropped } : {}),
      }
    }

    const hint =
      server.kind === "browser" && tabs && tabProblem(checked.problems)
        ? await tabHint(tabs.ctx, tabs.tokenId, tabs.publicUrl)
        : undefined

    const full = [hint, answerHint(sent, checked.problems)]
      .filter(Boolean)
      .join("\n")

    return { ...checked, ...(full ? { hint: full } : {}) }
  }

  let schema: unknown

  try {
    schema = JSON.parse(storedSchema ?? "")
  } catch {
    // A schema PCP cannot read checks nothing; the tool decides.
    return { fits: true, args, notes: [], renames: [] }
  }

  const problems = validate(schema, args, secretAt ? { secretAt } : {})

  if (problems.length === 0) {
    const misplaced =
      files && server.kind === "mcp"
        ? await filesAtPaths(schema, args, files)
        : []

    return misplaced.length === 0
      ? { fits: true, args, notes: [], renames: [] }
      : {
          fits: false,
          problems: misplaced,
          notes: [],
          renames: [],
          hint: PATH_HINT,
        }
  }

  const hint = answerHint(args, problems)

  return {
    fits: false,
    problems,
    notes: [],
    renames: [],
    ...(hint ? { hint } : {}),
  }
}

/** One problem per path argument that was given a kept file's handle. */
async function filesAtPaths(
  schema: unknown,
  args: Record<string, unknown>,
  files: KeptResultsOf,
): Promise<string[]> {
  const at = handlesAtPaths(schema, args)

  if (at.length === 0) {
    return []
  }

  const kept = new Set(await files([...new Set(at.flatMap(({ ids }) => ids))]))

  return at
    .filter(({ ids }) => ids.some((id) => kept.has(id)))
    .map(({ name }) => pathProblem(name))
}

/**
 * The arguments with each old name a call used renamed, as the tool's check
 * did, but with every value as it was sent (zod's parse has not touched
 * them, and a kept result's handle is still one).
 */
function renamedArgs(
  sent: Record<string, unknown>,
  renames: Rename[],
): Record<string, unknown> {
  return applyAliases(
    sent,
    Object.fromEntries(renames.map(({ from, to }) => [from, to])),
  ).args
}
