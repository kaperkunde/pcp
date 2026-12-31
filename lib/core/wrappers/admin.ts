import {
  OWN_SERVER_ID,
  OWN_SERVER_SLUG,
  ownToolMissing,
  tokenHasOwnTool,
  type OwnToolSwitches,
} from "../program-tools"
import type { ToolTier } from "../constants"
import type { VaultContext } from "../context"
import { db } from "../db"
import { keyedHash } from "../crypto"
import {
  canonicalOf,
  openWrapperSpec,
  sealedWrapperDefinition,
  WRAPPER_SPEC_SELECT,
} from "../spec-rows"
import { invalid, notFound, PcpError } from "../errors"
import type { GatewayServer } from "../gateway-servers"
import { newId } from "../ids"
import { assistantBounds, readPacingConfig } from "../pacing/config"
import {
  toWrapperPaceInput,
  wrapperPaceOutside,
  wrapperPaceWords,
  type WrapperPaceInput,
} from "../pacing/input"
import { canonicalJson } from "../permission-rules"
import { resolveSecretRef } from "../secret-refs"
import { createSecretNamedAfter } from "../secrets"
import { addToReach } from "../token-group-rows"
import { tierOfCalls } from "../tool-tiers"
import {
  contentInstance,
  definitionForNew,
  ensureDefinition,
  shareDescription,
  siblingInstances,
} from "../definition-rows"
import {
  definitionBasis,
  detachServer,
  type BindableDefinition,
} from "../definitions"
import { checkPersonalNote, setPersonalNote } from "../personal-notes"
import {
  askFirstLine,
  proposeToolAccess,
  settleChosenAccess,
  type AccessRule,
  type ProposedAccess,
  type ToolAccessArg,
} from "../proposed-access"
import {
  deleteServer,
  normalizeNameAndDescription,
  slugify,
  uniqueSlug,
  WRAPPER_URL,
} from "../servers"

import {
  openServer,
  openServers,
  SERVER_META_SELECT,
  serverCreateData,
  serverName,
  writeServer,
  serverSlug,
  serverSlugWhere,
} from "../server-meta"
import { syncWrapperTools } from "./catalogue"
import {
  browserServerIds,
  definitionHash,
  isFlow,
  isFlowTool,
  newFoundPlaces,
  readDefinition,
  resolveDefinition,
  type CallLevels,
  type Reach,
  type WrapperDefinition,
  type WrapperInput,
  type WrapperToolInput,
  type SecretBindingInput,
} from "./definition"
import { flowSites, type FlowSites } from "./flow-sites"
import { MAX_WRAPPERS } from "./limits"
import { applyProgramEdits, type ProgramEdit } from "./program-edits"
import type { SecretPart } from "./placeholders"
import { typedPartsLabel } from "./secret-literals"

/**
 * Making and changing wrappers. An assistant only ever asks: create_wrapper,
 * update_wrapper and delete_wrapper each make a request (kind
 * wrapper_change) that shows the owner the whole of what would change (every
 * program, schema, call, replaced tool and secret binding, before and after)
 * and writes nothing until they agree; then it writes exactly that, to the
 * wrapper as it was when they were asked (`basis`). The owner makes and
 * changes wrappers directly in PCP.
 */

export type WrapperShownTool = {
  name: string
  /** new | changed | removed | same, against the wrapper as it was. */
  status: "new" | "changed" | "removed" | "same"
  title: string | null
  description: string
  inputSchema: string
  /** What the program returns, when the tool declares it. */
  outputSchema: string | null
  annotations: string | null
  program: string
  /** The program before, when it changed. */
  previousProgram: string | null
  calls: string[]
  replaces: string[]
  /**
   * It drives the browser (definition.ts isFlowTool). Left out of a request
   * made before flows were told apart.
   */
  flow?: boolean
  /** A flow's sites, as far as its program's text says (flow-sites.ts). */
  sites?: FlowSites
  /**
   * Its tier once made (tool-tiers.ts): the highest of the tools it calls,
   * whatever its annotations propose. Left out of a request made before
   * tiers.
   */
  tier?: ToolTier
}

export type WrapperShownSecret = {
  secret: string
  tool: string
  serverName: string
  url: string
  argument: string
  template: string
  /** The owner types its value in on the page. */
  isNew: boolean
  /**
   * PCP found it written as it is in a program that types it into pages
   * (definition.ts SecretBinding `found`), with what the programs type of
   * it. Left out of a request made before places were found.
   */
  found?: { parts: SecretPart[] }
}

/** What the owner is shown, worked out when the request is made. */
export type WrapperShown = {
  title: string
  lines: string[]
  warning: string | null
  /** Whose levels the calls inside its tools follow, once this is made. */
  callLevels: CallLevels
  /** Any of its tools, once this is made, drives the browser. */
  flow?: boolean
  tools: WrapperShownTool[]
  secrets: WrapperShownSecret[]
  /**
   * The ranges of its pace outside what you let assistants set, in words:
   * only your yes on this request allows them. Absent from a request made
   * before wrappers had a pace.
   */
  paceOutside?: string[]
}

export type WrapperChangeAsk = {
  /** detach: the wrapper gets a definition of its own, and nothing else. */
  action: "create" | "update" | "delete" | "detach"
  /** The wrapper changed or deleted; null for a new one. */
  serverId: string | null
  /** The wrapper as it was when the owner was asked; null for a new one. */
  basis: string | null
  name: string
  description: string
  definition: WrapperDefinition | null
  /** A secret PCP does not hold yet, which the owner types in. */
  newSecret: string | null
  shown: WrapperShown
  /**
   * create: another wrapper of this definition, made only while the
   * definition is as the owner was shown it (definitions.ts
   * definitionBasis).
   */
  instanceOf?: { definitionId: string; basis: string }
  /** detach: the definition it shares now; a change since refuses. */
  detachFrom?: { definitionId: string }
  /** create: the owner's note it gets, which they read whole. */
  note?: string | null
  /**
   * create, update: levels and tiers the assistant proposed for its tools
   * (proposed-access.ts), shown filled in on the page and saved only as the
   * owner leaves them. Absent from a request made before there were any.
   */
  proposedAccess?: ProposedAccess | null
}

/** What get_wrapper and the owner's form read: other tools by short name. */
export type WrapperView = {
  id: string
  name: string
  slug: string
  description: string
  enabled: boolean
  callLevels: CallLevels
  /** A browser flow: one of its tools calls the browser. */
  flow: boolean
  tools: Array<
    Omit<WrapperToolInput, "calls" | "replaces"> & {
      calls: string[]
      replaces: string[]
    }
  >
  /** The places given by name; not the ones found in the programs. */
  secrets: Array<SecretBindingInput & { template: string }>
  /** The pace of its browser calls, when it has one of its own. */
  pace?: WrapperPaceInput
  /**
   * The secrets the programs type into pages by name as written, whose
   * places PCP made (definition.ts SecretBinding `found`), with what of each.
   */
  foundSecrets: FoundSecret[]
}

type InputSecret = SecretBindingInput & { template: string; found?: true }

/** A secret typed into pages by its name in a program, and what of it. */
export type FoundSecret = { secret: string; parts: SecretPart[] }

function basisOf(
  ctx: VaultContext,
  server: { name: string; description: string },
  hash: string,
): string {
  return keyedHash(
    ctx.dek,
    "pcp wrapper basis",
    canonicalJson([hash, server.name, server.description]),
  )
}

async function slugsById(
  ctx: VaultContext,
  ids: string[],
): Promise<Map<string, { slug: string; name: string }>> {
  const rows = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, id: { in: [...new Set(ids)] } },
    select: SERVER_META_SELECT,
  })

  return new Map(
    openServers(ctx, rows).map((row) => [
      row.id,
      { slug: row.slug, name: row.name },
    ]),
  )
}

/** Names a tool of one of these servers as people write it: server/tool. */
async function callNames(
  ctx: VaultContext,
  named: Array<{ serverId: string }>,
): Promise<(serverId: string, tool: string) => string> {
  const servers = await slugsById(
    ctx,
    named.map((ref) => ref.serverId),
  )

  return (serverId, tool) =>
    `${serverId === OWN_SERVER_ID ? OWN_SERVER_SLUG : (servers.get(serverId)?.slug ?? "(removed server)")}/${tool}`
}

/** A definition with other tools named by short name, as people write them. */
async function toInput(
  ctx: VaultContext,
  definition: WrapperDefinition,
): Promise<Pick<WrapperView, "tools" | "pace"> & { secrets: InputSecret[] }> {
  const ref = await callNames(ctx, [
    ...definition.tools.flatMap((tool) => [...tool.calls, ...tool.replaces]),
    ...definition.secrets,
  ])

  return {
    tools: definition.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: tool.annotations,
      program: tool.program,
      calls: tool.calls.map((call) => ref(call.serverId, call.tool)),
      replaces: tool.replaces.map((call) => ref(call.serverId, call.tool)),
    })),
    secrets: definition.secrets.map((binding) => ({
      secret: binding.secret,
      tool: ref(binding.serverId, binding.tool),
      argument: binding.argument,
      template: binding.template,
      ...(binding.found ? { found: binding.found } : {}),
    })),
    ...(definition.pace ? { pace: toWrapperPaceInput(definition.pace) } : {}),
  }
}

/** The places given by name, as a change or the owner's form takes them. */
function givenSecrets(
  secrets: InputSecret[],
): Array<SecretBindingInput & { template: string }> {
  return secrets.flatMap(({ found, ...binding }) => (found ? [] : [binding]))
}

async function loadWrapper(
  ctx: VaultContext,
  where: { slug: string } | { id: string },
) {
  const row = await db().mcpServer.findFirst({
    where: {
      ...("slug" in where
        ? serverSlugWhere(ctx, where.slug)
        : { vaultId: ctx.vaultId, id: where.id }),
      kind: "wrapper",
    },
    include: { wrapperSpec: true },
  })

  if (!row || !row.wrapperSpec) {
    throw notFound(
      "slug" in where ? `A wrapper called ${where.slug}` : "That wrapper",
    )
  }

  const { wrapperSpec, ...rest } = row
  const server = openServer(ctx, rest)
  // The hash is the keyed one, also for a row from before.
  const spec = openWrapperSpec(ctx, wrapperSpec)

  return {
    server,
    spec,
    definition: readDefinition(spec.definition),
  }
}

/** A wrapper as get_wrapper and the owner's pages show it. */
export async function getWrapper(
  ctx: VaultContext,
  where: { slug: string } | { id: string },
): Promise<WrapperView> {
  const { server, definition } = await loadWrapper(ctx, where)
  const { tools, secrets, pace } = await toInput(ctx, definition)

  return {
    id: server.id,
    name: server.name,
    slug: server.slug,
    description: server.description,
    enabled: server.enabled,
    callLevels: definition.callLevels ?? "token",
    flow: isFlow(definition, await browserServerIds(ctx)),
    tools,
    secrets: givenSecrets(secrets),
    foundSecrets: newFoundPlaces(null, definition).filter(
      (entry, index, all) =>
        all.findIndex((other) => other.secret === entry.secret) === index,
    ),
    ...(pace ? { pace } : {}),
  }
}

/** A wrapper's tools by name, each with the tools its program calls. */
export type WrapperCalls = {
  name: string
  slug: string
  tools: Array<{ name: string; calls: string[] }>
}

/**
 * What the wrappers among `ids` call, without programs or schemas: every
 * tool, or only those that call `calls` (a server by short name, or one tool
 * of it as server/tool), a wrapper with none left out.
 */
export async function listWrapperCalls(
  ctx: VaultContext,
  ids: string[],
  calls?: string,
): Promise<WrapperCalls[]> {
  const rows = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, id: { in: ids }, kind: "wrapper" },
    include: { wrapperSpec: true },
  })
  const wrappers = rows.flatMap(({ wrapperSpec, ...row }) => {
    if (!wrapperSpec) {
      return []
    }

    const { name, slug } = openServer(ctx, row)
    const { tools } = readDefinition(
      openWrapperSpec(ctx, wrapperSpec).definition,
    )

    return [{ name, slug, tools }]
  })
  const refs = await callNames(
    ctx,
    wrappers.flatMap(({ tools }) => tools.flatMap((tool) => tool.calls)),
  )
  const wanted = (ref: string) =>
    calls === undefined || ref === calls || ref.startsWith(`${calls}/`)

  return wrappers
    .map(({ tools, ...wrapper }) => ({
      ...wrapper,
      tools: tools
        .map((tool) => ({
          name: tool.name,
          calls: tool.calls.map((call) => refs(call.serverId, call.tool)),
        }))
        .filter((tool) => calls === undefined || tool.calls.some(wanted)),
    }))
    .filter((wrapper) => wrapper.tools.length > 0)
    .sort((a, b) => a.slug.localeCompare(b.slug))
}

/** No switch on: PCP's own tools every token has, and nothing more. */
const NO_SWITCHES: OwnToolSwitches = { webFetch: false, builtinTools: [] }

/** For an assistant: a tool it may name is one it sees and is not blocked from. */
export function reachOf(
  servers: GatewayServer[],
  switches: OwnToolSwitches = NO_SWITCHES,
): Reach {
  return (server, tool) => {
    // PCP's own tools a program may call: only those the token can call
    // itself, as a server's tool is only one it has.
    if (server.id === OWN_SERVER_ID) {
      return tokenHasOwnTool(switches, tool) ? null : ownToolMissing(tool)
    }

    const own = servers.find((entry) => entry.id === server.id)
    const found = own?.tools.find((entry) => entry.name === tool)

    return found && found.access !== "blocked"
      ? null
      : `${server.slug}/${tool} is not a tool this token may use.`
  }
}

function prettySchema(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** What the owner reads about a change, against the wrapper as it is. */
async function describe(
  ctx: VaultContext,
  {
    action,
    name,
    description,
    before,
    after,
    previousName,
  }: {
    action: WrapperChangeAsk["action"]
    name: string
    description: string
    before: WrapperDefinition | null
    after: WrapperDefinition | null
    previousName: string | null
  },
): Promise<WrapperShown> {
  const shownAfter = after ? await toInput(ctx, after) : null
  const shownBefore = before ? await toInput(ctx, before) : null
  const servers = await slugsById(
    ctx,
    (after?.secrets ?? []).map((binding) => binding.serverId),
  )
  const browserIds = await browserServerIds(ctx)
  const browsers = [...(await slugsById(ctx, [...browserIds])).values()].map(
    (server) => server.slug,
  )
  const tools: WrapperShownTool[] = []

  for (const [index, tool] of (shownAfter?.tools ?? []).entries()) {
    const old = shownBefore?.tools.find((entry) => entry.name === tool.name)
    const same = old !== undefined && canonicalJson(old) === canonicalJson(tool)
    const flow = isFlowTool(after!.tools[index]!, browserIds)

    tools.push({
      name: tool.name,
      status: !old ? "new" : same ? "same" : "changed",
      title: tool.title ?? null,
      description: tool.description,
      inputSchema: prettySchema(tool.inputSchema),
      outputSchema: tool.outputSchema ? prettySchema(tool.outputSchema) : null,
      annotations: tool.annotations ? JSON.stringify(tool.annotations) : null,
      program: tool.program,
      previousProgram: old && old.program !== tool.program ? old.program : null,
      calls: tool.calls,
      replaces: tool.replaces,
      flow,
      ...(flow ? { sites: flowSites(tool.program, browsers) } : {}),
      tier: await tierOfCalls(ctx, after!.tools[index]!.calls),
    })
  }

  for (const old of shownBefore?.tools ?? []) {
    if (!shownAfter?.tools.some((tool) => tool.name === old.name)) {
      tools.push({
        name: old.name,
        status: "removed",
        title: old.title ?? null,
        description: old.description,
        inputSchema: prettySchema(old.inputSchema),
        outputSchema: old.outputSchema ? prettySchema(old.outputSchema) : null,
        annotations: old.annotations ? JSON.stringify(old.annotations) : null,
        program: old.program,
        previousProgram: null,
        calls: old.calls,
        replaces: old.replaces,
        flow: before
          ? isFlowTool(
              before.tools.find((entry) => entry.name === old.name)!,
              browserIds,
            )
          : false,
      })
    }
  }

  const secrets: WrapperShownSecret[] = (after?.secrets ?? []).map(
    (binding, index) => ({
      secret: binding.secret,
      tool: shownAfter!.secrets[index]!.tool,
      serverName: servers.get(binding.serverId)?.name ?? "(removed server)",
      url: binding.url,
      argument: binding.argument,
      template: binding.template,
      isNew: binding.secretId === null,
      ...(binding.found
        ? { found: { parts: binding.parts ?? ["username", "password"] } }
        : {}),
    }),
  )
  const replaced = [
    ...new Set(
      tools.flatMap((tool) => (tool.status === "removed" ? [] : tool.replaces)),
    ),
  ]
  const changed = tools.filter((tool) => tool.status !== "same")
  const flow =
    action !== "delete" &&
    tools.some((tool) => tool.status !== "removed" && tool.flow === true)

  const title =
    action === "create"
      ? `Add the wrapper ${name}?`
      : action === "delete"
        ? `Delete the wrapper ${previousName ?? name}?`
        : `Change the wrapper ${previousName ?? name}?`

  const paceBefore = before?.pace ? wrapperPaceWords(before.pace) : []
  const paceAfter = after?.pace ? wrapperPaceWords(after.pace) : []
  const paceChanged =
    canonicalJson(before?.pace ?? null) !== canonicalJson(after?.pace ?? null)
  const paceOutside =
    action !== "delete" && after?.pace && paceChanged
      ? wrapperPaceOutside(
          after.pace,
          assistantBounds(await readPacingConfig(ctx)),
        )
      : []
  const paceLines =
    action === "delete"
      ? []
      : paceAfter.length > 0
        ? [
            `${action === "update" && paceChanged ? (paceBefore.length > 0 ? "New pace" : "Its own pace") : "Its own pace"} for the browser calls its tools make, in place of yours (a site you paced yourself never goes faster): ${paceAfter.join("; ")}${action === "update" && paceChanged && paceBefore.length > 0 ? ` (was: ${paceBefore.join("; ")})` : ""}`,
          ]
        : action === "update" && paceBefore.length > 0
          ? [
              `Its own pace goes (was: ${paceBefore.join("; ")}): its browser calls follow yours.`,
            ]
          : []

  const lines = [
    ...(action === "delete"
      ? [
          `Its tools stop working for every assistant, and the tools it stands in for show in search again.`,
        ]
      : [
          ...(previousName && previousName !== name
            ? [`New name: ${name}`]
            : []),
          ...(description ? [`Description: ${description}`] : []),
          `Tools: ${tools
            .filter((tool) => tool.status !== "removed")
            .map((tool) => tool.name)
            .join(", ")}`,
          ...(action === "update"
            ? [
                changed.length > 0
                  ? `Changed: ${changed.map((tool) => `${tool.name} (${tool.status})`).join(", ")}`
                  : "No tool changes.",
              ]
            : []),
          ...(replaced.length > 0
            ? [
                `Left out of search for every assistant, as the wrapper stands in for them (still callable): ${replaced.join(", ")}`,
              ]
            : []),
          ...(action === "update" &&
          (before?.callLevels ?? "token") !== (after?.callLevels ?? "token")
            ? [
                `The calls inside its tools now follow ${after?.callLevels === "approved" ? "your approval of the wrapper (they were at each token's own levels)" : "each token's own levels (they followed your approval of the wrapper)"}.`,
              ]
            : []),
          ...paceLines,
          ...(flow
            ? [
                `A browser flow: its tools drive PCP's browser as the token that calls them, on the sites that token may open.${action === "create" ? " Like every new tool, each asks you first for every token until you allow it." : ""}`,
              ]
            : []),
          after?.callLevels === "approved"
            ? "Each tool runs its program in PCP, with the arguments it is called with, and calls only the tools listed for it. Those calls are approved here: they run whatever a token's own level for them is, so a token needs only a level for the wrapper's tool."
            : "Each tool runs its program in PCP, with the arguments it is called with, and calls only the tools listed for it, at the calling token's own levels.",
        ]),
  ]
  const approvedCalls =
    action !== "delete" && after?.callLevels === "approved"
      ? [
          ...new Set(
            tools.flatMap((tool) =>
              tool.status === "removed" ? [] : tool.calls,
            ),
          ),
        ]
      : []

  const given = secrets.filter((binding) => !binding.found)
  const typed = secrets.filter((binding) => binding.found)
  const givenWarning =
    given.length > 0
      ? `PCP will put ${given
          .map(
            (binding) =>
              `your secret "${binding.secret}"${binding.isNew ? " (new: you type its value in below)" : ""} into the argument ${binding.argument} of ${binding.tool} (${binding.serverName}, ${binding.url})`,
          )
          .join(
            "; ",
          )}. The programs never see it and PCP takes it out of what that tool answers, but what the tool does with it is up to the tool: allow it only where that argument is meant for a credential.`
      : null
  const typedWarning =
    typed.length > 0
      ? `Found in the programs: they type ${typed
          .map(
            (binding) =>
              `your secret "${binding.secret}" (${typedPartsLabel(binding.found!.parts)})`,
          )
          .join(
            ", ",
          )} into pages with ${[...new Set(typed.map((binding) => binding.tool))].join(", ")}. PCP types it only at the sites you bound it to, or after asking you, never anywhere else; the programs never see it.`
      : null
  const secretWarning =
    [givenWarning, typedWarning].filter((part) => part !== null).join(" ") ||
    null
  const warning =
    [
      approvedCalls.length > 0
        ? `Any token you let use these tools can make these calls through them, whatever its own levels for ${approvedCalls.join(", ")} are.`
        : null,
      secretWarning,
      paceOutside.length > 0
        ? `Its pace goes past what you let assistants set without asking: ${paceOutside.join("; ")}. Making this change allows it for this wrapper.`
        : null,
    ]
      .filter((part) => part !== null)
      .join(" ") || null

  return {
    title,
    lines,
    warning,
    callLevels: after?.callLevels ?? "token",
    flow,
    tools,
    secrets,
    ...(paceOutside.length > 0 ? { paceOutside } : {}),
  }
}

/**
 * The request for a new wrapper, checked as if it were being made: every
 * name it uses, every program, every secret's place.
 */
export async function proposeWrapper(
  ctx: VaultContext,
  input: WrapperInput,
  servers: GatewayServer[],
  switches: OwnToolSwitches = NO_SWITCHES,
): Promise<WrapperChangeAsk> {
  await assertRoomForWrapper(ctx)
  const resolved = await resolveDefinition(ctx, input, {
    reach: reachOf(servers, switches),
    allowNewSecret: true,
  })

  return {
    action: "create",
    serverId: null,
    basis: null,
    name: resolved.name,
    description: resolved.description,
    definition: resolved.definition,
    newSecret: resolved.newSecret,
    shown: await describe(ctx, {
      action: "create",
      name: resolved.name,
      description: resolved.description,
      before: null,
      after: resolved.definition,
      previousName: null,
    }),
  }
}

/** A new wrapper's note, for the owner to read whole with the rest. */
export function withWrapperNote(
  ask: WrapperChangeAsk,
  input: string | undefined,
): WrapperChangeAsk {
  const note = checkPersonalNote(input)

  if (!note) {
    return ask
  }

  return {
    ...ask,
    note,
    shown: {
      ...ask.shown,
      lines: [
        ...ask.shown.lines,
        `Your note on it, which every assistant that sees it reads as yours:\n${note}`,
      ],
    },
  }
}

/**
 * The levels and tiers an assistant proposes with a new or changed wrapper
 * (tool_access), against the tools it will have; `hidden` are the tools of
 * the wrapper it changes that the token has blocked, which it cannot name.
 */
export function withWrapperAccess(
  ask: WrapperChangeAsk,
  arg: ToolAccessArg | undefined,
  hidden: Set<string> = new Set(),
): WrapperChangeAsk {
  if (arg === undefined) {
    return ask
  }

  if (!ask.definition || (ask.action !== "create" && ask.action !== "update")) {
    throw invalid(
      "tool_access goes with a new wrapper or a change to one's tools.",
    )
  }

  const proposedAccess = proposeToolAccess(arg, {
    tools: ask.definition.tools.map((tool) => ({
      name: tool.name,
      title: tool.title ?? null,
    })),
    hidden,
    label: `The wrapper ${ask.name}`,
  })

  return {
    ...ask,
    proposedAccess,
    shown: {
      ...ask.shown,
      lines: ask.shown.lines.map((line) =>
        line === askFirstLine(false) ? askFirstLine(true) : line,
      ),
    },
  }
}

/**
 * The request for another wrapper of a definition the token sees: the
 * definition's programs, calls, secret places and descriptions, shown in
 * full as a new wrapper's are, under a name of its own. Nothing of it comes
 * from the assistant but the name (and a note, withWrapperNote).
 */
export async function proposeWrapperInstance(
  ctx: VaultContext,
  bound: Pick<BindableDefinition, "id" | "name" | "basis" | "instances">,
  input: { name: string },
): Promise<WrapperChangeAsk> {
  await assertRoomForWrapper(ctx)
  const source = await contentInstance(ctx, bound.id)

  if (!source || source.kind !== "wrapper") {
    throw invalid("That wrapper has no program to make another of.")
  }

  const { server, definition } = await loadWrapper(ctx, { id: source.id })
  const name = normalizeNameAndDescription({
    name: input.name,
    description: "",
  }).name
  const shown = await describe(ctx, {
    action: "create",
    name,
    description: server.description,
    before: null,
    after: definition,
    previousName: null,
  })

  return {
    action: "create",
    serverId: null,
    basis: null,
    name,
    description: server.description,
    definition,
    newSecret: null,
    instanceOf: { definitionId: bound.id, basis: bound.basis },
    shown: {
      ...shown,
      title: `Add the wrapper ${name}, another of ${bound.name}?`,
      lines: [
        `Another wrapper of ${bound.name}, beside ${bound.instances.map((each) => each.slug).join(", ")}: it shares their programs, calls, secret places and tool descriptions, so a change to those changes every one of them`,
        askFirstLine(false),
        ...shown.lines,
      ],
    },
  }
}

/**
 * The request to give a wrapper a definition of its own: a copy of what it
 * shares now, so that a change to it no longer reaches the others, or
 * theirs it. Nothing else of it changes.
 */
export async function proposeWrapperDetach(
  ctx: VaultContext,
  slug: string,
): Promise<WrapperChangeAsk> {
  const { server, spec, definition } = await loadWrapper(ctx, { slug })
  const others = await siblingInstances(ctx, server.id)

  if (!server.definitionId || others.length === 0) {
    throw invalid(
      `${slug} is the only wrapper of its definition: there is nothing to detach it from.`,
    )
  }

  return {
    action: "detach",
    serverId: server.id,
    basis: basisOf(ctx, server, spec.hash),
    name: server.name,
    description: server.description,
    definition: null,
    newSecret: null,
    detachFrom: { definitionId: server.definitionId },
    shown: {
      title: `Detach the wrapper ${server.name}?`,
      lines: [
        `Wrapper: ${server.name} (${server.slug})`,
        `Shares its definition with: ${others.map((other) => other.slug).join(", ")}`,
        `It gets a definition of its own, a copy of the programs, calls, secret places and descriptions it has now. From then on a change to it does not reach ${others.length === 1 ? "the other" : "the others"}, and theirs does not reach it`,
        "Nothing else changes: its tools, levels and note stay as they are",
      ],
      warning: null,
      callLevels: definition.callLevels ?? "token",
      tools: [],
      secrets: [],
    },
  }
}

/**
 * A tool of an existing wrapper changed by program edits (#215): its program
 * is the one it has with `programEdits` applied (program-edits.ts), and every
 * other field given replaces its own; one left out is kept.
 */
export type WrapperToolEdit = Partial<Omit<WrapperToolInput, "program">> & {
  name: string
  programEdits: ProgramEdit[]
}

/** What update_wrapper takes: only what changes. */
export type WrapperChanges = {
  name?: string
  description?: string
  /** Tools to add, or to replace whole, by name; or one's program edits. */
  tools?: Array<WrapperToolInput | WrapperToolEdit>
  /** Tools to take out, by name. */
  removeTools?: string[]
  /** Every place a secret goes, replacing the ones it has. */
  secrets?: SecretBindingInput[]
  /** Whose levels the calls inside its tools follow; kept when left out. */
  callLevels?: CallLevels
  /** The pace of its browser calls; kept when left out, null for none. */
  pace?: WrapperPaceInput | null
}

export async function proposeWrapperChange(
  ctx: VaultContext,
  slug: string,
  changes: WrapperChanges,
  servers: GatewayServer[],
  switches: OwnToolSwitches = NO_SWITCHES,
): Promise<WrapperChangeAsk> {
  const { server, spec, definition } = await loadWrapper(ctx, { slug })
  const current = await toInput(ctx, definition)
  const removed = new Set(changes.removeTools ?? [])
  // A tool's program edits apply to it as it stands; what they make is then
  // checked as a whole program is, below.
  const upserts = (changes.tools ?? []).map((entry): WrapperToolInput => {
    if (!("programEdits" in entry)) {
      return entry
    }

    const { programEdits, ...given } = entry
    const tool = current.tools.find((each) => each.name === entry.name)

    if (!tool || removed.has(entry.name)) {
      throw invalid(
        `${slug} has no tool called ${entry.name} to edit: program_edits change a tool it has. Give a new tool whole, with its program.`,
      )
    }

    const kept = Object.fromEntries(
      Object.entries(given).filter(([, value]) => value !== undefined),
    )

    return {
      ...tool,
      ...kept,
      program: applyProgramEdits(entry.name, tool.program, programEdits),
    }
  })

  for (const name of removed) {
    if (!current.tools.some((tool) => tool.name === name)) {
      throw invalid(`${slug} has no tool called ${name}.`)
    }
  }

  const tools = [
    ...current.tools
      .filter((tool) => !removed.has(tool.name))
      .map((tool) => upserts.find((entry) => entry.name === tool.name) ?? tool),
    ...upserts.filter(
      (entry) => !current.tools.some((tool) => tool.name === entry.name),
    ),
  ]
  const resolved = await resolveDefinition(
    ctx,
    {
      name: changes.name ?? server.name,
      description: changes.description ?? server.description,
      tools,
      // The places found in the programs are found again, in the programs
      // as they will be.
      secrets: changes.secrets ?? givenSecrets(current.secrets),
      callLevels: changes.callLevels ?? definition.callLevels ?? "token",
      pace: changes.pace === undefined ? (current.pace ?? null) : changes.pace,
    },
    {
      reach: reachOf(servers, switches),
      allowNewSecret: true,
      exceptServerId: server.id,
    },
  )

  // A binding the owner approved keeps its secret, even renamed since.
  resolved.definition.secrets = resolved.definition.secrets.map((binding) => {
    const kept = definition.secrets.find(
      (old) =>
        old.secret === binding.secret &&
        old.serverId === binding.serverId &&
        old.tool === binding.tool &&
        old.argument === binding.argument,
    )
    return kept?.secretId ? { ...binding, secretId: kept.secretId } : binding
  })

  if (resolved.definition.secrets.every((binding) => binding.secretId)) {
    resolved.newSecret = null
  }

  if (
    definitionHash(ctx, resolved.definition) === spec.hash &&
    resolved.name === server.name &&
    resolved.description === server.description
  ) {
    throw invalid(`That would not change ${slug}.`)
  }

  return {
    action: "update",
    serverId: server.id,
    basis: basisOf(ctx, server, spec.hash),
    name: resolved.name,
    description: resolved.description,
    definition: resolved.definition,
    newSecret: resolved.newSecret,
    shown: await describe(ctx, {
      action: "update",
      name: resolved.name,
      description: resolved.description,
      before: definition,
      after: resolved.definition,
      previousName: server.name,
    }),
  }
}

export async function proposeWrapperDelete(
  ctx: VaultContext,
  slug: string,
): Promise<WrapperChangeAsk> {
  const { server, spec, definition } = await loadWrapper(ctx, { slug })

  return {
    action: "delete",
    serverId: server.id,
    basis: basisOf(ctx, server, spec.hash),
    name: server.name,
    description: server.description,
    definition: null,
    newSecret: null,
    shown: await describe(ctx, {
      action: "delete",
      name: server.name,
      description: server.description,
      before: definition,
      after: null,
      previousName: server.name,
    }),
  }
}

async function assertRoomForWrapper(ctx: VaultContext): Promise<void> {
  const count = await db().mcpServer.count({
    where: { vaultId: ctx.vaultId, kind: "wrapper" },
  })

  if (count >= MAX_WRAPPERS) {
    throw invalid(
      `This vault has ${MAX_WRAPPERS} wrappers, as many as PCP keeps. Delete one first.`,
    )
  }
}

/**
 * The bindings' secrets, each by its id: the one the owner typed in, saved
 * now, or one by that name added since the request was made.
 */
async function withSecretIds(
  ctx: VaultContext,
  definition: WrapperDefinition,
  {
    newSecret,
    secretValue,
    wrapperName,
  }: {
    newSecret: string | null
    secretValue: string | undefined
    wrapperName: string
  },
): Promise<WrapperDefinition> {
  if (!definition.secrets.some((binding) => binding.secretId === null)) {
    return definition
  }

  let id: string | null = null

  if (secretValue) {
    id = (
      await createSecretNamedAfter(ctx, {
        base: newSecret ?? "Secret",
        value: secretValue,
        description: `Put by the wrapper ${wrapperName} into the calls the owner allowed.`,
      })
    ).id
  } else if (newSecret) {
    id =
      (
        await resolveSecretRef(ctx, newSecret, {
          kind: "wrapper_binding",
        })
      )?.id ?? null
  }

  if (!id) {
    throw invalid(`Enter the value of the secret "${newSecret ?? "?"}".`)
  }

  return {
    ...definition,
    secrets: definition.secrets.map((binding) =>
      binding.secretId === null ? { ...binding, secretId: id } : binding,
    ),
  }
}

/** Every bound server is still at the address the owner was shown. */
async function checkBoundAddresses(
  ctx: VaultContext,
  definition: WrapperDefinition,
): Promise<void> {
  const servers = await db()
    .mcpServer.findMany({
      where: {
        vaultId: ctx.vaultId,
        id: { in: definition.secrets.map((binding) => binding.serverId) },
      },
      select: SERVER_META_SELECT,
    })
    .then((rows) => openServers(ctx, rows))

  for (const binding of definition.secrets) {
    const server = servers.find((entry) => entry.id === binding.serverId)

    if (!server || server.url !== binding.url) {
      throw new PcpError(
        "state",
        `The server the secret "${binding.secret}" goes to has been removed or moved since this was asked, so nothing changed. Ask again.`,
      )
    }
  }
}

/**
 * The owner agreed: the change is made as they saw it, or not at all when
 * the wrapper changed since. Returns what the assistant is told.
 */
export async function applyWrapperChange(
  ctx: VaultContext,
  ask: WrapperChangeAsk,
  {
    tokenId,
    secretValue,
    access = [],
    made,
  }: {
    tokenId: string
    secretValue?: string
    /** The levels and tiers the owner left on the page (proposed-access.ts). */
    access?: AccessRule[]
    /** Filled in with the wrapper a create made. */
    made?: { ids: string[] }
  },
): Promise<string> {
  if (ask.action === "create") {
    await assertRoomForWrapper(ctx)

    // Another wrapper of a definition: as the owner was shown it, or not.
    if (
      ask.instanceOf &&
      (await definitionBasis(ctx, ask.instanceOf.definitionId)) !==
        ask.instanceOf.basis
    ) {
      throw new PcpError(
        "state",
        "The wrapper this would be another of has changed since this was asked (or is gone), so nothing was added. Ask again.",
      )
    }

    const definition = await withSecretIds(ctx, ask.definition!, {
      newSecret: ask.newSecret,
      secretValue,
      wrapperName: ask.name,
    })
    await checkBoundAddresses(ctx, definition)
    const id = await createWrapperRow(
      ctx,
      ask.name,
      ask.description,
      definition,
      ask.instanceOf?.definitionId ?? null,
    )
    made?.ids.push(id)

    if (ask.note) {
      await setPersonalNote(ctx, "server", id, ask.note)
    }

    // A token that reaches only some servers reaches the wrapper it asked for.
    await addToReach(ctx, tokenId, { serverId: id })

    const slug = serverSlug(
      ctx,
      await db().mcpServer.findUniqueOrThrow({
        where: { id },
        select: SERVER_META_SELECT,
      }),
    )

    const levels = await settleChosenAccess(ctx, {
      serverId: id,
      tokenId,
      rules: access,
    })

    return `The wrapper ${ask.name} was added as ${slug}, with ${definition.tools.length} tool${definition.tools.length === 1 ? "" : "s"}: ${definition.tools.map((tool) => `${slug}/${tool.name}`).join(", ")}.${levels ? ` ${levels}` : ""}`
  }

  const { server, spec } = await loadWrapper(ctx, { id: ask.serverId! })

  if (basisOf(ctx, server, spec.hash) !== ask.basis) {
    throw new PcpError(
      "state",
      `${server.name} has changed since this was asked, so nothing changed. Read it again with get_wrapper and ask again.`,
    )
  }

  if (ask.action === "delete") {
    await deleteServer(ctx, server.id)
    return `The wrapper ${server.name} was deleted.`
  }

  if (ask.action === "detach") {
    if (server.definitionId !== ask.detachFrom?.definitionId) {
      throw new PcpError(
        "state",
        `${server.name} has changed since this was asked, so nothing changed. Ask again.`,
      )
    }

    await detachServer(ctx, server.id)
    return `The wrapper ${server.name} (${server.slug}) has a definition of its own now: a change to it reaches no other wrapper.`
  }

  const definition = await withSecretIds(ctx, ask.definition!, {
    newSecret: ask.newSecret,
    secretValue,
    wrapperName: ask.name,
  })
  await checkBoundAddresses(ctx, definition)
  await writeWrapper(ctx, server.id, ask.name, ask.description, definition)
  const levels = await settleChosenAccess(ctx, {
    serverId: server.id,
    tokenId,
    rules: access,
  })

  return `The wrapper ${ask.name} (${server.slug}) was changed as asked.${levels ? ` ${levels}` : ""}`
}

async function createWrapperRow(
  ctx: VaultContext,
  name: string,
  description: string,
  definition: WrapperDefinition,
  /** Another wrapper of this definition, whose description it takes. */
  definitionId: string | null = null,
): Promise<string> {
  const id = newId()
  const shared = definitionId
    ? await definitionForNew(ctx, definitionId, "wrapper")
    : null

  await db().$transaction([
    db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "wrapper",
        name,
        slug: await uniqueSlug(ctx, slugify(name)),
        description: shared?.description ?? description,
        url: WRAPPER_URL,
        authType: "none",
        definitionId: shared?.id ?? null,
      }),
    }),
    db().wrapperSpec.create({
      data: {
        serverId: id,
        ...sealedWrapperDefinition(
          ctx,
          id,
          JSON.stringify(definition),
          canonicalJson(definition),
        ),
      },
    }),
  ])
  await syncWrapperTools(ctx, { id })
  await ensureDefinition(ctx, id)

  return id
}

async function writeWrapper(
  ctx: VaultContext,
  id: string,
  name: string,
  description: string,
  definition: WrapperDefinition,
): Promise<void> {
  await db().$transaction(async (tx) => {
    await writeServer(ctx, id, { name, description }, tx)
    await tx.wrapperSpec.update({
      where: { serverId: id },
      data: sealedWrapperDefinition(
        ctx,
        id,
        JSON.stringify(definition),
        canonicalJson(definition),
      ),
    })
  })
  await syncWrapperTools(ctx, { id })
  await shareWrapper(ctx, id)
}

/**
 * Gives every other instance of a wrapper's definition its program and
 * description, and rebuilds their tools: what a wrapper is, is the
 * definition's.
 */
async function shareWrapper(ctx: VaultContext, id: string): Promise<void> {
  await shareDescription(ctx, id)

  const siblings = (await siblingInstances(ctx, id)).filter(
    (sibling) => sibling.kind === "wrapper",
  )

  if (siblings.length === 0) {
    return
  }

  const spec = openWrapperSpec(
    ctx,
    await db().wrapperSpec.findUniqueOrThrow({
      where: { serverId: id },
      select: WRAPPER_SPEC_SELECT,
    }),
  )

  for (const sibling of siblings) {
    const { count } = await db().wrapperSpec.updateMany({
      where: { serverId: sibling.id, hash: { not: spec.hash } },
      data: sealedWrapperDefinition(
        ctx,
        sibling.id,
        spec.definition,
        canonicalOf(spec.definition),
      ),
    })

    if (count > 0) {
      await syncWrapperTools(ctx, { id: sibling.id })
    }
  }
}

/**
 * The owner's own save, from PCP's pages: checked as an assistant's request
 * is, against every tool in the vault, with secrets the owner already holds.
 */
export async function saveWrapperByOwner(
  ctx: VaultContext,
  id: string | null,
  input: WrapperInput,
): Promise<{
  id: string
  /**
   * The places found in the programs that it did not have (definition.ts
   * newFoundPlaces), for the owner to be told of.
   */
  found: FoundSecret[]
}> {
  const existing = id ? await loadWrapper(ctx, { id }) : null

  if (!existing) {
    await assertRoomForWrapper(ctx)
  }

  const resolved = await resolveDefinition(ctx, input, {
    allowNewSecret: false,
    ...(existing ? { exceptServerId: existing.server.id } : {}),
  })

  if (existing) {
    await writeWrapper(
      ctx,
      existing.server.id,
      resolved.name,
      resolved.description,
      resolved.definition,
    )
    return {
      id: existing.server.id,
      found: newFoundPlaces(existing.definition, resolved.definition),
    }
  }

  return {
    id: await createWrapperRow(
      ctx,
      resolved.name,
      resolved.description,
      resolved.definition,
    ),
    found: newFoundPlaces(null, resolved.definition),
  }
}

/** Wrappers that stand in for a server's tools, by tool, for its page. */
export async function replacedTools(
  ctx: VaultContext,
  serverId: string,
): Promise<Map<string, Array<{ id: string; name: string; tool: string }>>> {
  const wrappers = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, kind: "wrapper" },
    include: { wrapperSpec: true },
  })
  const found = new Map<
    string,
    Array<{ id: string; name: string; tool: string }>
  >()

  for (const wrapper of wrappers) {
    if (!wrapper.wrapperSpec) {
      continue
    }

    for (const tool of readDefinition(
      openWrapperSpec(ctx, wrapper.wrapperSpec).definition,
    ).tools) {
      for (const replaced of tool.replaces) {
        if (replaced.serverId === serverId) {
          const list = found.get(replaced.tool) ?? []
          list.push({
            id: wrapper.id,
            name: serverName(ctx, wrapper),
            tool: tool.name,
          })
          found.set(replaced.tool, list)
        }
      }
    }
  }

  return found
}

/**
 * The owner shows a replaced tool in search again: it is taken out of what
 * every wrapper's tools replace, each wrapper otherwise as it was.
 */
export async function showReplacedTool(
  ctx: VaultContext,
  serverId: string,
  toolName: string,
): Promise<void> {
  const wrappers = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, kind: "wrapper" },
    include: { wrapperSpec: true },
  })

  for (const wrapper of wrappers) {
    if (!wrapper.wrapperSpec) {
      continue
    }

    const definition = readDefinition(
      openWrapperSpec(ctx, wrapper.wrapperSpec).definition,
    )
    let changed = false
    const tools = definition.tools.map((tool) => {
      const replaces = tool.replaces.filter(
        (ref) => !(ref.serverId === serverId && ref.tool === toolName),
      )
      changed ||= replaces.length !== tool.replaces.length
      return { ...tool, replaces }
    })

    if (changed) {
      const { name, description } = openServer(ctx, wrapper)
      await writeWrapper(ctx, wrapper.id, name, description, {
        ...definition,
        tools,
      })
    }
  }
}
