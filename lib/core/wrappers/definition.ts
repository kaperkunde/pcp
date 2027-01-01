import {
  isProgramTool,
  OWN_SERVER_ID,
  OWN_SERVER_SLUG,
  PROGRAM_TOOL_NAMES,
} from "../program-tools"
import { z } from "zod"

import { checkSyntax } from "../code/quickjs"
import type { VaultContext } from "../context"
import { SECRET_PLACEHOLDER } from "../constants"
import { db } from "../db"
import { contentHash, openWrapperSpec, WRAPPER_SPEC_SELECT } from "../spec-rows"
import { openTools, TOOL_SCHEMA_SELECT, TOOL_NAME_SELECT } from "../tool-rows"
import {
  openServers,
  SERVER_NAME_SELECT,
  serverSlugsWhere,
} from "../server-meta"
import { invalid } from "../errors"
import { hiddenCharacter, withoutPresentation } from "../memories"
import { outlineSchema } from "../openapi/outline"
import { parsePointer } from "../openapi/patch"
import {
  emptyPace,
  fromWrapperPaceInput,
  type WrapperPaceInput,
} from "../pacing/input"
import type { WrapperPace } from "../pacing/limits"
import { browserToolSpec } from "../browser/tools"
import { canonicalJson } from "../permission-rules"
import { resolveSecretRef } from "../secret-refs"
import { secretNameTaken, validateSecretName } from "../secrets"
import { normalizeNameAndDescription } from "../servers"
import type { CatalogueTool } from "../catalogue"

import {
  MAX_ARGUMENT_POINTER_CHARS,
  MAX_CALLS_PER_TOOL,
  MAX_PROGRAM_CHARS,
  MAX_SECRET_BINDINGS,
  MAX_SECRET_TEMPLATE_CHARS,
  MAX_WRAPPER_DESCRIPTION_CHARS,
  MAX_WRAPPER_SCHEMA_CHARS,
  MAX_WRAPPER_TOOLS,
} from "./limits"
import type { SecretPart } from "./placeholders"
import { hasReference } from "./schema-check"
import { secretLiterals } from "./secret-literals"
import { requireFeature } from "../edition"
import { offServers } from "../off-servers"
import { currentToolName } from "../voice/device/names"

/**
 * What a wrapper is: its tools, each a program over the vault's other tools
 * with the arguments it takes, the tools it calls and the ones it replaces
 * in search, and the places the owner allowed a secret to go. Stored as
 * JSON in wrapper_spec, by server id (a server added later under the same
 * short name never inherits a secret or a call); shown to people and
 * assistants by short name.
 */

/** A tool of another server, by the server's id. */
export type ToolRef = { serverId: string; tool: string }

export type WrapperAnnotations = {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export type WrapperTool = {
  name: string
  title: string | null
  description: string
  /** JSON Schema of the arguments, an object. */
  inputSchema: Record<string, unknown>
  /**
   * JSON Schema of what the program returns, when it declares one: a return
   * that does not fit is an error to the caller. Left out when there is none,
   * so a definition without one is stored (and hashed) as it always was.
   */
  outputSchema?: Record<string, unknown>
  annotations: WrapperAnnotations | null
  /** The body of an async function; its arguments are `args`. */
  program: string
  /** Every tool the program may call. */
  calls: ToolRef[]
  /** Tools it stands in for: they drop out of search and list_tools. */
  replaces: ToolRef[]
}

/**
 * One place the owner allowed a secret: `secret` (the name the program
 * writes in {"$secret": …}) goes into the argument at `argument` (a JSON
 * Pointer) of one tool, written as `template`, while that tool's server is
 * at `url`. `secretId` is null only in a request whose secret the owner is
 * to type in.
 *
 * `found`: PCP found the name written as it is in a program that types it
 * into pages ({"$secret": "<name>"} in a tool that calls the browser's
 * type), so the place is the browser's type at /text, made when the
 * definition is checked rather than asked for (resolveDefinition), and
 * approved with the rest of the wrapper. Typing it still passes the
 * browser's own gate (browser-secrets.ts admitSecretUse). Left out of the
 * places an assistant or a repository document gives (admin.ts toInput):
 * made again from the programs every time. Stored only when true, so a
 * definition without one hashes as it always did.
 *
 * `parts`: what may be typed of it there, the login name, the value or
 * both. A found place has what the programs name of it, and nothing else is
 * let through (run.ts, placeholders.ts matchGrant); a place given by name
 * has none, which is both, as it always was.
 */
export type SecretBinding = {
  secret: string
  secretId: string | null
  serverId: string
  tool: string
  argument: string
  template: string
  url: string
  found?: true
  parts?: SecretPart[]
}

/**
 * Whose levels the calls inside a wrapper's tools follow. "token": the
 * calling token's own for each tool called, so a wrapper reaches no further
 * than the token does. "approved": none of them: the owner approved exactly
 * the calls a tool lists, and a token's level for the wrapper's tool is all
 * it needs.
 */
export type CallLevels = "approved" | "token"

export type WrapperDefinition = {
  version: 1
  tools: WrapperTool[]
  secrets: SecretBinding[]
  /**
   * Only "approved" is stored: a definition without it follows the token's
   * levels, as every wrapper did before the setting existed.
   */
  callLevels?: "approved"
  /**
   * The pace of the browser calls its tools make (lib/core/pacing/), in
   * place of the owner's: approved with the rest, so one outside what
   * assistants may set was shown to the owner as such. Left out when it has
   * none, so a definition without one is stored (and hashed) as it was.
   */
  pace?: WrapperPace
}

/** A tool as an assistant or the owner sends it: other tools as server/tool. */
export type WrapperToolInput = {
  name: string
  title?: string | null
  description: string
  inputSchema: unknown
  outputSchema?: unknown
  annotations?: WrapperAnnotations | null
  program: string
  calls: string[]
  replaces?: string[]
}

export type SecretBindingInput = {
  secret: string
  tool: string
  argument: string
  template?: string | null
}

export type WrapperInput = {
  name: string
  description?: string
  tools: WrapperToolInput[]
  secrets?: SecretBindingInput[]
  /** Left out: "approved" for a new wrapper. */
  callLevels?: CallLevels
  /** The pace of its browser calls; left out or null for none. */
  pace?: WrapperPaceInput | null
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/
const ANNOTATION_KEYS = new Set([
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
])

const refSchema = z.object({ serverId: z.string(), tool: z.string() })
const rangeSchema = z.object({ minMs: z.number(), maxMs: z.number() })

const storedSchema = z.object({
  version: z.literal(1),
  tools: z.array(
    z.object({
      name: z.string(),
      title: z.string().nullable(),
      description: z.string(),
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
      annotations: z
        .object({
          readOnlyHint: z.boolean().optional(),
          destructiveHint: z.boolean().optional(),
          idempotentHint: z.boolean().optional(),
          openWorldHint: z.boolean().optional(),
        })
        .nullable(),
      program: z.string(),
      calls: z.array(refSchema),
      replaces: z.array(refSchema),
    }),
  ),
  secrets: z.array(
    z.object({
      secret: z.string(),
      secretId: z.string().nullable(),
      serverId: z.string(),
      tool: z.string(),
      argument: z.string(),
      template: z.string(),
      url: z.string(),
      found: z.literal(true).optional(),
      parts: z.array(z.enum(["username", "password"])).optional(),
    }),
  ),
  callLevels: z.literal("approved").optional(),
  pace: z
    .object({
      actions: rangeSchema.optional(),
      navigations: rangeSchema.optional(),
      tools: z.record(z.string(), rangeSchema).optional(),
    })
    .optional(),
})

/** A stored definition, checked as it is read. */
export function readDefinition(json: string): WrapperDefinition {
  return storedSchema.parse(JSON.parse(json)) as WrapperDefinition
}

/** What a request was asked against, and what the owner approves. */
export function definitionHash(
  ctx: VaultContext,
  definition: WrapperDefinition,
): string {
  return contentHash(ctx, "wrapper", canonicalJson(definition))
}

/** What a wrapper's tools are in the catalogue. */
export function catalogueTools(definition: WrapperDefinition): CatalogueTool[] {
  return definition.tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations ?? undefined,
    operation: JSON.stringify({
      calls: tool.calls,
      replaces: tool.replaces,
      ...(definition.callLevels ? { callLevels: definition.callLevels } : {}),
    }),
    ...(tool.outputSchema
      ? {
          output: outlineSchema(tool.outputSchema),
          outputSchema: tool.outputSchema,
        }
      : {}),
  }))
}

/**
 * A wrapper tool's catalogue row's calls and replaced tools, and whose levels
 * its calls follow.
 */
export function readWrapperOperation(json: string | null): {
  calls: ToolRef[]
  replaces: ToolRef[]
  callLevels: CallLevels
} {
  try {
    const parsed = z
      .object({
        calls: z.array(refSchema),
        replaces: z.array(refSchema),
        callLevels: z.literal("approved").optional(),
      })
      .parse(JSON.parse(json ?? ""))
    return { ...parsed, callLevels: parsed.callLevels ?? "token" }
  } catch {
    // A row that does not say counts as calling something unknown: blocked.
    return {
      calls: [{ serverId: "", tool: "" }],
      replaces: [],
      callLevels: "token",
    }
  }
}

/**
 * A browser flow: a wrapper tool whose program drives the vault's browser,
 * which an assistant writes after doing a site task step by step, so the
 * task becomes one call. A tool is one when its `calls` name any tool of a
 * browser server, and a wrapper is one when any of its tools is. Derived,
 * never stored: the definition (and its hash) stays as it is.
 */
export function isFlowTool(
  tool: Pick<WrapperTool, "calls">,
  browserIds: ReadonlySet<string>,
): boolean {
  return tool.calls.some((call) => browserIds.has(call.serverId))
}

export function isFlow(
  definition: Pick<WrapperDefinition, "tools">,
  browserIds: ReadonlySet<string>,
): boolean {
  return definition.tools.some((tool) => isFlowTool(tool, browserIds))
}

/** The vault's browser servers, by id, for isFlow and isFlowTool. */
export async function browserServerIds(
  ctx: Pick<VaultContext, "vaultId">,
): Promise<Set<string>> {
  const rows = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, kind: "browser" },
    select: { id: true },
  })

  return new Set(rows.map((row) => row.id))
}

/** The vault's wrappers that are browser flows, by id. */
export async function flowWrapperIds(ctx: VaultContext): Promise<Set<string>> {
  const browserIds = await browserServerIds(ctx)

  if (browserIds.size === 0) {
    return new Set()
  }

  const specs = (
    await db().wrapperSpec.findMany({
      where: { server: { vaultId: ctx.vaultId } },
      select: WRAPPER_SPEC_SELECT,
    })
  ).map((row) => ({ serverId: row.serverId, ...openWrapperSpec(ctx, row) }))

  return new Set(
    specs.flatMap((spec) => {
      try {
        return isFlow(readDefinition(spec.definition), browserIds)
          ? [spec.serverId]
          : []
      } catch {
        return []
      }
    }),
  )
}

/** "server/tool", split at its first slash. */
export function splitRef(ref: string): { slug: string; tool: string } | null {
  const at = ref.indexOf("/")
  return at > 0 && at < ref.length - 1
    ? { slug: ref.slice(0, at), tool: ref.slice(at + 1) }
    : null
}

/** What may be named: the token's view for an assistant, all for the owner. */
export type Reach = (
  server: { id: string; slug: string },
  tool: string,
) => string | null

type KnownServer = {
  id: string
  slug: string
  name: string
  kind: string
  url: string
}

/**
 * Refuses a character that does not show on screen. Prose (names,
 * descriptions, titles) has lost its emoji presentation selectors before it
 * gets here; anything else that names or runs something (a program, a
 * pointer, a template, a schema) keeps them, and so is refused for them too.
 */
function visible(text: string, what: string, hint = "take it out"): void {
  const hidden = hiddenCharacter(text)

  if (hidden) {
    throw invalid(
      `${what} has a character that does not show on screen (${hidden}); the owner reads it as it is, so ${hint}.`,
    )
  }
}

/**
 * A wrapper as asked for, checked and resolved: every name it uses is a
 * tool PCP has (and, for an assistant, one of its own it is not blocked
 * from), every program compiles, and every secret goes to an argument of a
 * tool its wrapper calls. A secret a program types into pages by its name
 * as written, one PCP holds, gets its place there too (`found`). Throws
 * what is wrong, for the asker to fix.
 * `newSecret` is a secret's name PCP does not hold yet, for the owner to
 * type in (an assistant's request has at most one).
 */
export async function resolveDefinition(
  ctx: VaultContext,
  input: WrapperInput,
  {
    reach,
    allowNewSecret,
    exceptServerId,
  }: {
    /** For an assistant: whether it may name this tool. */
    reach?: Reach
    /** An assistant may name one secret PCP does not hold; the owner none. */
    allowNewSecret: boolean
    /** The wrapper being changed, which may not call itself. */
    exceptServerId?: string
  },
): Promise<{
  name: string
  description: string
  definition: WrapperDefinition
  newSecret: string | null
}> {
  const { name, description } = normalizeNameAndDescription({
    name: withoutPresentation(String(input.name ?? "")),
    description: withoutPresentation(String(input.description ?? "")),
  })
  visible(name, "The name")
  visible(description, "The description")

  const callLevels: CallLevels = input.callLevels ?? "approved"

  if (callLevels !== "approved" && callLevels !== "token") {
    throw invalid(
      'call_levels is "approved" (the calls its tools list run on your approval of the wrapper) or "token" (at the calling token\'s own levels).',
    )
  }

  const pace = input.pace
    ? fromWrapperPaceInput(input.pace, (tool) => !!browserToolSpec(tool))
    : null

  if (!Array.isArray(input.tools) || input.tools.length === 0) {
    throw invalid("A wrapper has at least one tool.")
  }

  if (input.tools.length > MAX_WRAPPER_TOOLS) {
    throw invalid(`A wrapper has at most ${MAX_WRAPPER_TOOLS} tools.`)
  }

  const secretsIn = input.secrets ?? []

  if (secretsIn.length > MAX_SECRET_BINDINGS) {
    throw invalid(
      `A wrapper puts a secret in at most ${MAX_SECRET_BINDINGS} places.`,
    )
  }

  // Every server/tool named anywhere, looked up at once.
  const refs = new Set<string>()
  for (const tool of input.tools) {
    for (const ref of [...(tool.calls ?? []), ...(tool.replaces ?? [])]) {
      refs.add(String(ref))
    }
  }
  for (const binding of secretsIn) {
    refs.add(String(binding.tool))
  }

  const slugs = new Set<string>()
  for (const ref of refs) {
    const split = splitRef(ref)

    if (!split) {
      throw invalid(
        `Name other tools as server/tool, like "github/list_issues", not "${ref.slice(0, 100)}".`,
      )
    }

    slugs.add(split.slug)
  }

  const servers: KnownServer[] = openServers(
    ctx,
    await db().mcpServer.findMany({
      where: serverSlugsWhere(ctx, [...slugs]),
      select: SERVER_NAME_SELECT,
    }),
  ).map(({ id, slug, name, kind, url }) => ({ id, slug, name, kind, url }))
  const bySlug = new Map(servers.map((server) => [server.slug, server]))
  const tools = openTools(
    ctx,
    await db().mcpTool.findMany({
      where: { serverId: { in: servers.map((server) => server.id) } },
      select: { ...TOOL_SCHEMA_SELECT, ...TOOL_NAME_SELECT },
    }),
  )
  const offHere = await offServers(ctx, servers)
  const toolKey = (serverId: string, tool: string) => `${serverId}\n${tool}`
  const schemas = new Map(
    tools.map((tool) => [toolKey(tool.serverId, tool.name), tool.inputSchema]),
  )

  const resolve = (
    ref: string,
    what: string,
  ): ToolRef & { server: KnownServer } => {
    const split = splitRef(ref)!
    const server = bySlug.get(split.slug)

    // pcp/<tool>: one of PCP's own tools a program may call (#164), when
    // no server of the vault is called pcp. A token's programs call it only
    // where the token can call it itself, checked when the call is made.
    if (!server && split.slug === OWN_SERVER_SLUG) {
      if (!isProgramTool(split.tool)) {
        throw invalid(
          `${what}: ${ref} is not one of PCP's own tools a program may call. They are: ${PROGRAM_TOOL_NAMES.map((name) => `pcp/${name}`).join(", ")}.`,
        )
      }

      const refused = reach?.(
        { id: OWN_SERVER_ID, slug: OWN_SERVER_SLUG },
        split.tool,
      )

      if (refused) {
        throw invalid(`${what}: ${refused}`)
      }

      return {
        serverId: OWN_SERVER_ID,
        tool: split.tool,
        server: {
          id: OWN_SERVER_ID,
          slug: OWN_SERVER_SLUG,
          name: "PCP",
          kind: "pcp",
          url: "",
        },
      }
    }

    if (!server) {
      throw invalid(`${what}: there is no server called ${split.slug}.`)
    }

    if (server.kind === "wrapper" || server.id === exceptServerId) {
      throw invalid(
        `${what}: ${ref} is a wrapper's tool, and a wrapper calls other servers' tools, never a wrapper's.`,
      )
    }

    // No browser flows where there is no browser, and no wrapper over an
    // SSH server or a service where there is none (lib/core/edition.ts).
    const off = offHere.get(server.id)

    if (off) {
      requireFeature(off)
    }

    const name = currentToolName(server.kind, split.tool)

    if (!schemas.has(toolKey(server.id, name))) {
      throw invalid(`${what}: ${split.slug} has no tool called ${split.tool}.`)
    }

    const refused = reach?.(server, name)

    if (refused) {
      throw invalid(`${what}: ${refused}`)
    }

    return { serverId: server.id, tool: name, server }
  }

  const names = new Set<string>()
  const resolvedTools: WrapperTool[] = []

  for (const tool of input.tools) {
    const toolName = String(tool.name ?? "")

    if (!TOOL_NAME.test(toolName)) {
      throw invalid(
        `A tool's name is 1 to 64 letters, digits, dots, dashes or underscores, not "${toolName.slice(0, 100)}".`,
      )
    }

    if (names.has(toolName)) {
      throw invalid(`Two tools are called ${toolName}.`)
    }
    names.add(toolName)

    const what = `The tool ${toolName}`
    const title =
      tool.title === undefined || tool.title === null
        ? null
        : withoutPresentation(String(tool.title)).trim().slice(0, 200) || null
    const toolDescription = withoutPresentation(
      String(tool.description ?? ""),
    ).trim()

    if (!toolDescription) {
      throw invalid(`${what} needs a description, for assistants to find it.`)
    }

    if (toolDescription.length > MAX_WRAPPER_DESCRIPTION_CHARS) {
      throw invalid(
        `${what}'s description is longer than ${MAX_WRAPPER_DESCRIPTION_CHARS.toLocaleString("en")} characters.`,
      )
    }

    visible(toolDescription, `${what}'s description`)

    if (title) {
      visible(title, `${what}'s title`)
    }

    const schema = tool.inputSchema

    if (
      schema === null ||
      typeof schema !== "object" ||
      Array.isArray(schema) ||
      (schema as { type?: unknown }).type !== "object"
    ) {
      throw invalid(
        `${what}'s input_schema is a JSON Schema for an object: {"type": "object", "properties": {…}}.`,
      )
    }

    const schemaText = JSON.stringify(schema)

    if (schemaText.length > MAX_WRAPPER_SCHEMA_CHARS) {
      throw invalid(
        `${what}'s input_schema is longer than ${MAX_WRAPPER_SCHEMA_CHARS.toLocaleString("en")} characters of JSON.`,
      )
    }

    visible(schemaText, `${what}'s input_schema`)

    let outputSchema: Record<string, unknown> | undefined

    if (tool.outputSchema !== undefined && tool.outputSchema !== null) {
      const declared = tool.outputSchema

      if (
        typeof declared !== "object" ||
        Array.isArray(declared) ||
        Object.keys(declared).length === 0
      ) {
        throw invalid(
          `${what}'s output_schema is a JSON Schema for what the program returns, like {"type": "object", "properties": {…}}; leave it out to say nothing.`,
        )
      }

      const outputText = JSON.stringify(declared)

      if (outputText.length > MAX_WRAPPER_SCHEMA_CHARS) {
        throw invalid(
          `${what}'s output_schema is longer than ${MAX_WRAPPER_SCHEMA_CHARS.toLocaleString("en")} characters of JSON.`,
        )
      }

      visible(outputText, `${what}'s output_schema`)

      if (hasReference(declared)) {
        throw invalid(
          `${what}'s output_schema has a $ref, which is not followed: write the shape out where it is used.`,
        )
      }

      outputSchema = declared as Record<string, unknown>
    }

    let annotations: WrapperAnnotations | null = null

    if (tool.annotations) {
      if (
        typeof tool.annotations !== "object" ||
        Array.isArray(tool.annotations)
      ) {
        throw invalid(`${what}'s annotations are an object of hints.`)
      }

      annotations = {}

      for (const [key, value] of Object.entries(tool.annotations)) {
        if (!ANNOTATION_KEYS.has(key) || typeof value !== "boolean") {
          throw invalid(
            `${what}'s annotations take readOnlyHint, destructiveHint, idempotentHint and openWorldHint, each true or false.`,
          )
        }

        annotations[key as keyof WrapperAnnotations] = value
      }
    }

    const program = String(tool.program ?? "").replace(/\r\n?/g, "\n")

    if (!program.trim()) {
      throw invalid(`${what} needs a program.`)
    }

    if (program.length > MAX_PROGRAM_CHARS) {
      throw invalid(
        `${what}'s program is ${program.length.toLocaleString("en")} characters; a wrapper's tool has ${MAX_PROGRAM_CHARS.toLocaleString("en")} at most, for the owner to read.`,
      )
    }

    visible(
      program,
      `${what}'s program`,
      "take it out, or write it in a string as an escape (\\u200D)",
    )

    const problem = await checkSyntax(program)

    if (problem) {
      throw invalid(`${what}'s program does not compile: ${problem}`)
    }

    const callRefs = [...new Set((tool.calls ?? []).map(String))]

    if (callRefs.length === 0) {
      throw invalid(
        `${what} names the tools its program calls, in calls: ["server/tool", …].`,
      )
    }

    if (callRefs.length > MAX_CALLS_PER_TOOL) {
      throw invalid(`${what} calls at most ${MAX_CALLS_PER_TOOL} tools.`)
    }

    const calls = callRefs.map((ref) => {
      const { serverId, tool: name } = resolve(ref, what)
      return { serverId, tool: name }
    })
    const replaces = [...new Set((tool.replaces ?? []).map(String))].map(
      (ref) => {
        const { serverId, tool: name } = resolve(ref, what)

        if (
          !calls.some(
            (call) => call.serverId === serverId && call.tool === name,
          )
        ) {
          throw invalid(
            `${what} replaces ${ref}, which it does not call: a tool stands in only for what it calls.`,
          )
        }

        return { serverId, tool: name }
      },
    )

    resolvedTools.push({
      name: toolName,
      title,
      description: toolDescription,
      inputSchema: schema as Record<string, unknown>,
      ...(outputSchema ? { outputSchema } : {}),
      annotations,
      program,
      calls,
      replaces,
    })
  }

  let newSecret: string | null = null
  const places = new Set<string>()
  const secrets: SecretBinding[] = []

  for (const binding of secretsIn) {
    const secretName = String(binding.secret ?? "").trim()
    const nameProblem = validateSecretName(secretName)

    if (nameProblem) {
      throw invalid(`A secret's name: ${nameProblem}`)
    }

    const { serverId, tool, server } = resolve(
      String(binding.tool),
      `The secret "${secretName}"`,
    )

    if (server.id === OWN_SERVER_ID) {
      throw invalid(
        `A secret never goes to one of PCP's own tools (${binding.tool}).`,
      )
    }

    // The browser takes a secret only as type's text, typed as it is, and
    // only where the owner allows it at the moment of typing
    // (lib/core/browser-secrets.ts): the binding says the wrapper may.
    if (
      server.kind === "browser" &&
      (tool !== "type" ||
        String(binding.argument ?? "") !== "/text" ||
        (binding.template !== undefined &&
          binding.template !== null &&
          String(binding.template) !== SECRET_PLACEHOLDER))
    ) {
      throw invalid(
        `A secret goes to the browser only as type's text, as it is: browser/type, argument "/text", and no template. PCP types it where the owner allows it.`,
      )
    }

    if (
      !resolvedTools.some((entry) =>
        entry.calls.some(
          (call) => call.serverId === serverId && call.tool === tool,
        ),
      )
    ) {
      throw invalid(
        `The secret "${secretName}" goes to ${binding.tool}, which none of the wrapper's tools calls.`,
      )
    }

    const argument = String(binding.argument ?? "")

    if (
      !argument.startsWith("/") ||
      argument === "/" ||
      argument.length > MAX_ARGUMENT_POINTER_CHARS
    ) {
      throw invalid(
        `The secret "${secretName}" goes into one argument, named by a JSON Pointer like "/api_key" or "/auth/token".`,
      )
    }

    visible(argument, `Where the secret "${secretName}" goes`)

    const tokens = parsePointer(argument)
    checkArgumentInSchema(schemas.get(toolKey(serverId, tool)), tokens, {
      secret: secretName,
      ref: String(binding.tool),
    })

    // Several secrets may go to one place (a login name and a password,
    // both typed by browser/type at /text); each, once.
    const place = `${serverId}\n${tool}\n${argument}\n${secretName}`

    if (places.has(place)) {
      throw invalid(
        `The secret "${secretName}" goes to ${binding.tool} at ${argument} twice.`,
      )
    }
    places.add(place)

    const template =
      binding.template === undefined || binding.template === null
        ? SECRET_PLACEHOLDER
        : String(binding.template)

    if (
      !template.includes(SECRET_PLACEHOLDER) ||
      template.length > MAX_SECRET_TEMPLATE_CHARS
    ) {
      throw invalid(
        `How the secret "${secretName}" is written has ${SECRET_PLACEHOLDER} where the value goes, like "Bearer ${SECRET_PLACEHOLDER}".`,
      )
    }

    visible(template, `How the secret "${secretName}" is written`)

    const existing = await resolveSecretRef(ctx, secretName, {
      kind: "wrapper_binding",
      typed: server.kind === "browser",
    })

    // A name taken by a secret that goes nowhere but the browser (one-time
    // codes) or PCP's own: never sent, and never typed in anew over it.
    if (!existing && (await secretNameTaken(ctx, secretName))) {
      throw invalid(
        `The secret "${secretName}" is not one PCP sends to ${binding.tool}: it is one-time codes, which only the browser types, or one PCP keeps for a server.`,
      )
    }

    if (!existing) {
      if (!allowNewSecret) {
        throw invalid(`There is no secret called "${secretName}".`)
      }

      if (newSecret !== null && newSecret !== secretName) {
        throw invalid(
          `PCP does not hold the secrets "${newSecret}" and "${secretName}": the owner types in one new secret with a request. Ask them to add the other under Secrets first, or ask for it in a later change.`,
        )
      }

      newSecret = secretName
    }

    secrets.push({
      secret: secretName,
      secretId: existing?.id ?? null,
      serverId,
      tool,
      argument,
      template,
      url: server.url,
    })
  }

  secrets.push(
    ...(await foundBindings(ctx, resolvedTools, servers, places, secrets)),
  )

  return {
    name,
    description,
    definition: {
      version: 1,
      tools: resolvedTools,
      secrets,
      ...(callLevels === "approved" ? { callLevels } : {}),
      ...(pace && !emptyPace(pace) ? { pace } : {}),
    },
    newSecret,
  }
}

/** A secret a program types into pages by a fixed name, one PCP holds. */
export type TypedByName = {
  secret: string
  secretId: string
  /** The browser server whose type takes it. */
  server: { id: string; url: string }
  /** What the programs type of it, in a stable order. */
  parts: SecretPart[]
}

/**
 * The secrets the programs type into pages by name as written
 * (secret-literals.ts): for each tool that calls a browser's type
 * (`typers`, those browser servers), each name its program writes in
 * {"$secret": …} that PCP holds, by that exact name, as a secret the
 * browser can type, with the parts the programs name of it. The one
 * reading of it, for a definition being checked and for a repository's
 * review (repos/found-review.ts).
 */
export async function secretsTypedByName(
  ctx: VaultContext,
  tools: Array<{ program: string; typers: Array<{ id: string; url: string }> }>,
): Promise<TypedByName[]> {
  const typed: TypedByName[] = []
  const held = new Map<string, string | null>()

  for (const tool of tools) {
    if (tool.typers.length === 0) {
      continue
    }

    for (const { name, parts } of secretLiterals(tool.program)) {
      if (validateSecretName(name)) {
        continue
      }

      if (!held.has(name)) {
        const existing = await resolveSecretRef(ctx, name, {
          kind: "wrapper_binding",
          typed: true,
        })
        // By its exact name, as the call will name it.
        held.set(name, existing?.name === name ? existing.id : null)
      }

      const secretId = held.get(name)

      if (!secretId) {
        continue
      }

      for (const server of tool.typers) {
        const entry = typed.find(
          (each) => each.secret === name && each.server.id === server.id,
        )

        if (entry) {
          entry.parts = (["username", "password"] as const).filter(
            (part) => entry.parts.includes(part) || parts.includes(part),
          )
        } else {
          typed.push({ secret: name, secretId, server, parts: [...parts] })
        }
      }
    }
  }

  return typed
}

/**
 * The places of the secrets the programs type into pages by name as
 * written (secretsTypedByName), at that type's /text, unless a place given
 * already says so. Only the browser, which asks at the moment of typing
 * whatever a place says (browser-secrets.ts admitSecretUse); a secret sent
 * to any other tool goes without asking, so it needs a place the owner was
 * asked for by name. A name PCP does not hold gets none: the run that types
 * it is refused, saying how to ask for it (run.ts).
 */
async function foundBindings(
  ctx: VaultContext,
  tools: WrapperTool[],
  servers: Array<{ id: string; kind: string; url: string }>,
  places: Set<string>,
  given: SecretBinding[],
): Promise<SecretBinding[]> {
  const typed = await secretsTypedByName(
    ctx,
    tools.map((tool) => ({
      program: tool.program,
      typers: tool.calls.flatMap((call) => {
        const server = servers.find((entry) => entry.id === call.serverId)
        return server?.kind === "browser" && call.tool === "type"
          ? [{ id: server.id, url: server.url }]
          : []
      }),
    })),
  )
  const found: SecretBinding[] = []

  for (const entry of typed) {
    const place = `${entry.server.id}\ntype\n/text\n${entry.secret}`

    if (places.has(place)) {
      continue
    }
    places.add(place)

    if (given.length + found.length >= MAX_SECRET_BINDINGS) {
      throw invalid(
        `The wrapper's programs type more secrets into pages than the ${MAX_SECRET_BINDINGS} places a wrapper has.`,
      )
    }

    found.push({
      secret: entry.secret,
      secretId: entry.secretId,
      serverId: entry.server.id,
      tool: "type",
      argument: "/text",
      template: SECRET_PLACEHOLDER,
      url: entry.server.url,
      found: true,
      parts: entry.parts,
    })
  }

  return found
}

/**
 * The found places of `after` that `before` does not have, or has for less
 * of the secret: what the owner is to be told is new.
 */
export function newFoundPlaces(
  before: Pick<WrapperDefinition, "secrets"> | null,
  after: Pick<WrapperDefinition, "secrets">,
): Array<{ secret: string; parts: SecretPart[] }> {
  return after.secrets.flatMap((binding) => {
    if (!binding.found) {
      return []
    }

    const covered = before?.secrets.some(
      (old) =>
        old.serverId === binding.serverId &&
        old.tool === binding.tool &&
        old.argument === binding.argument &&
        old.secret === binding.secret &&
        (old.parts === undefined ||
          (binding.parts ?? ["username", "password"]).every((part) =>
            old.parts!.includes(part),
          )),
    )

    return covered
      ? []
      : [
          {
            secret: binding.secret,
            parts: binding.parts ?? ["username", "password"],
          },
        ]
  })
}

/**
 * A secret's argument as the tool's own schema describes it, where it says:
 * the first step has to be one of its properties when it takes no others.
 */
function checkArgumentInSchema(
  schemaText: string | undefined,
  tokens: string[],
  { secret, ref }: { secret: string; ref: string },
): void {
  let schema: unknown

  try {
    schema = JSON.parse(schemaText ?? "")
  } catch {
    return
  }

  if (schema === null || typeof schema !== "object") {
    return
  }

  const { properties, additionalProperties } = schema as {
    properties?: Record<string, unknown>
    additionalProperties?: unknown
  }

  if (
    properties &&
    typeof properties === "object" &&
    additionalProperties === false &&
    !Object.hasOwn(properties, tokens[0]!)
  ) {
    throw invalid(
      `The secret "${secret}" goes to ${ref}'s argument "${tokens[0]}", which it does not take. Its arguments: ${Object.keys(properties).slice(0, 30).join(", ")}.`,
    )
  }
}
