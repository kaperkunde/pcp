import {
  PROGRAM_TOOL_GROUPS,
  PROGRAM_TOOLS,
  type ProgramTool,
  type ProgramToolGroup,
} from "./constants"

export {
  PROGRAM_TOOL_GROUPS,
  PROGRAM_TOOLS,
  type ProgramTool,
  type ProgramToolGroup,
}

/**
 * PCP's own tools a program may call (#164): a wrapper's tool and a
 * run_<tier> program reach them through pcp.call("pcp", "<tool>", args),
 * and a wrapper lists them in `calls` as "pcp/<tool>". This is the one
 * place that says which: data tools that read or write the owner's files
 * and the web, never an admin or owner tool (register_server, propose_*,
 * the secret tools, memory, update_pcp, the permission tools, delete...).
 * An addition goes here, with its tier, and gets a line in
 * program-tools.test.ts, which also checks the tier against the tool.
 *
 * A token's programs call one exactly when the token can call it itself
 * (tokenHasOwnTool), and then through the same validator, tier gate,
 * levels, duplicate guard and request log as execute_<tier>'s dispatch of
 * the tool (gateway.ts ownProgramCall).
 */

/** What a wrapper's `calls` and the duplicate guard call PCP's own tools. */
export const OWN_SERVER_ID = "pcp"
export const OWN_SERVER_SLUG = "pcp"

export const PROGRAM_TOOL_NAMES: readonly string[] = PROGRAM_TOOLS.map(
  (tool) => tool.name,
)

export function programTool(name: string): ProgramTool | null {
  return PROGRAM_TOOLS.find((tool) => tool.name === name) ?? null
}

/** Whether a program may ever call this tool of PCP's. */
export function isProgramTool(name: string): boolean {
  return programTool(name) !== null
}

/** The token's switches that decide which of these tools it has. */
export type OwnToolSwitches = {
  /** "Read web pages". */
  webFetch: boolean
  /** api_token.builtin_tools, as parseBuiltinTools reads it. */
  builtinTools: readonly string[]
}

/**
 * Whether a token can call this tool of PCP's at all, as the gateway
 * registers it: web_search with "Search the web" on, web_fetch with "Read
 * web pages" on, the others for every token (the stores and providers it
 * reaches, and its levels, decide each call). Its programs call one exactly
 * when this holds.
 */
export function tokenHasOwnTool(token: OwnToolSwitches, name: string): boolean {
  switch (name) {
    case "web_search":
      return token.builtinTools.includes("web_search")
    case "web_fetch":
      return token.webFetch
    default:
      return isProgramTool(name)
  }
}

/** The switch under Can also that gives a token this tool, if one does. */
export function ownToolSwitch(name: string): string | null {
  switch (name) {
    case "web_search":
      return "Search the web"
    case "web_fetch":
      return "Read web pages"
    default:
      return null
  }
}

/**
 * Why a token's program may not call one of these tools it lacks: the
 * switch under Can also on the token's page that gives the token the tool.
 */
export function ownToolMissing(name: string): string {
  const named = ownToolSwitch(name)

  return named
    ? `This token's programs may not call pcp/${name}: the token cannot call it until the owner turns on "${named}" under Can also on the token's page in PCP.`
    : `This token's programs may not call pcp/${name}: the token does not have it.`
}

/**
 * What api_token.builtin_tools may hold: "Search the web" alone. It held
 * boxes for programs once (#164); a stored name other than these is
 * ignored on read and dropped on the next save.
 */
const STORED_SWITCHES: readonly string[] = ["web_search"]

/**
 * A token's stored choice as the names it still means, each once:
 * anything else (an edited export, a box from before, a tool since
 * removed) is dropped.
 */
export function parseBuiltinTools(stored: unknown): string[] {
  let parsed: unknown = stored

  if (typeof stored === "string") {
    try {
      parsed = JSON.parse(stored)
    } catch {
      return []
    }
  }

  if (!Array.isArray(parsed)) {
    return []
  }

  const chosen = new Set(parsed.filter((name) => typeof name === "string"))

  return STORED_SWITCHES.filter((name) => chosen.has(name))
}

export function storeBuiltinTools(names: readonly string[]): string {
  return JSON.stringify(parseBuiltinTools(names))
}
