import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, sha256Hex } from "../crypto"
import { db } from "../db"
import { siblingInstances } from "../definition-rows"
import { invalid, PcpError } from "../errors"
import type { OwnerNotice } from "../owner-notices"
import { canonicalJson } from "../permission-rules"
import { SERVER_META_SELECT, serverName } from "../server-meta"
import { checkReason } from "../sign-in-changes"
import {
  requireChangeable,
  type ServiceSettingsArgs,
  type ServiceSettingsAsk,
} from "./changes"
import { imageRepository, pathWithin } from "./definition"
import {
  EngineError,
  imageConfig,
  pullImage,
  resolveDigests,
  verifyProvenance,
  type ImageConfig,
  type ServiceHost,
} from "./engine"
import { foldersWords } from "./folders"
import { MAX_UPDATE_HISTORY, MAX_UPDATE_REASON_CHARS } from "./limits"
import {
  ImageTrustSchema,
  ProvenanceError,
  type ImageTrust,
} from "./provenance"
import { loadService, type LoadedService } from "./services"

/**
 * Updates PCP makes to a service by itself, once the owner said for that
 * service which image and tag to follow and which GitHub repository,
 * workflow and branch must have built it (provenance.ts). Off until then.
 *
 * A new image is looked for after a request that brought the vault's key
 * (upstream.ts autoUpdateServices), when the owner says so on its page, or
 * when an assistant the owner allows its `update` tool calls it
 * (upstream.ts updateServiceNow), never on a timer. It is deployed only while
 * every one of these holds, looked at again for each image:
 *
 * - its digest has a signed provenance the owner's choice matches;
 * - it is no older build than the one that runs (a tag can be moved back);
 * - it asks for no port, volume or root user the running one did not;
 * - the service, its definition and the owner's choice are as they were.
 *
 * It changes the image alone: the folders of its SSH server a service was
 * given (folders.ts) stay exactly those, looked at again before the
 * container is touched.
 *
 * Else the service runs on as it is and the image is held: shown on the
 * service's page and in the bell, where the owner runs it or does not. Only
 * the pinned digest changes. One that does not come up healthy is taken
 * back (upstream.ts updateTo) and not tried again by itself.
 *
 * The choice and the log are columns with one writer each, sealed: a pause
 * during an update is never undone by what the update writes.
 */

export type AutoUpdateChoice = ImageTrust & { paused: boolean }

export type HeldKind =
  /** No provenance that passes yet: looked at again each time. */
  | "unverified"
  /** Built before the image that runs. */
  | "older"
  /** Asks for more than the image that runs. */
  | "needs"
  /** It did not come up healthy. */
  | "failed"
  /** The owner's own update moved off it: no news to them. */
  | "replaced"

export type HeldImage = {
  image: string
  kind: HeldKind
  /** In words, with nothing of the container's own. */
  reason: string
  /** What went wrong as it was said, the container's lines too. */
  detail: string | null
  /** When it was first and last held for this. */
  since: string
  at: string
}

export type UpdateRecord = {
  at: string
  from: string
  to: string
  /** PCP by itself, the owner on the page, or a request they agreed to. */
  by: "automatic" | "owner" | "request"
  /** restored: the image from before runs again. */
  outcome: "updated" | "restored" | "failed"
}

export type UpdateLog = {
  history: UpdateRecord[]
  held: HeldImage | null
  /** The last look that could not be finished. */
  problem: { at: string; message: string } | null
  checkedAt: string | null
  /** An update under way; found by a later look, PCP stopped during it. */
  pending: { from: string; to: string } | null
  /** Which run built an image, for the one that runs. */
  built: { image: string; run: number | null } | null
}

const EMPTY: UpdateLog = {
  history: [],
  held: null,
  problem: null,
  checkedAt: null,
  pending: null,
  built: null,
}

type Column = "choice" | "log"

const aad = (id: string, column: Column) => `service_updates:${id}:${column}`

function seal(ctx: VaultContext, id: string, column: Column, value: unknown) {
  return asBytes(encryptString(ctx.dek, JSON.stringify(value), aad(id, column)))
}

function open(
  ctx: VaultContext,
  id: string,
  column: Column,
  sealed: Uint8Array | null | undefined,
): unknown {
  return sealed
    ? JSON.parse(decryptString(ctx.dek, Buffer.from(sealed), aad(id, column)))
    : null
}

function readRow(
  ctx: VaultContext,
  id: string,
  row: { choice: Uint8Array | null; log: Uint8Array | null } | null,
): { choice: AutoUpdateChoice | null; log: UpdateLog } {
  return {
    choice: open(ctx, id, "choice", row?.choice) as AutoUpdateChoice | null,
    log: {
      ...EMPTY,
      ...(open(ctx, id, "log", row?.log) as Partial<UpdateLog> | null),
    },
  }
}

/** The owner's choice for a service, and what PCP did with it. */
export async function readUpdates(
  ctx: VaultContext,
  id: string,
): Promise<{ choice: AutoUpdateChoice | null; log: UpdateLog }> {
  return readRow(
    ctx,
    id,
    await db().serviceUpdates.findFirst({
      where: { serverId: id, server: { vaultId: ctx.vaultId } },
    }),
  )
}

/** Changes the log as it is now: read and written in one transaction. */
export async function changeLog(
  ctx: VaultContext,
  id: string,
  change: (log: UpdateLog) => Partial<UpdateLog>,
): Promise<void> {
  await db().$transaction(async (tx) => {
    const { log } = readRow(
      ctx,
      id,
      await tx.serviceUpdates.findUnique({ where: { serverId: id } }),
    )
    const next = { ...log, ...change(log) }
    const sealed = seal(ctx, id, "log", {
      ...next,
      history: next.history.slice(0, MAX_UPDATE_HISTORY),
    })

    await tx.serviceUpdates.upsert({
      where: { serverId: id },
      create: { serverId: id, log: sealed },
      update: { log: sealed },
    })
  })
}

/** An update made, or tried, at the top of the history. */
export function recorded(
  log: UpdateLog,
  entry: Omit<UpdateRecord, "at">,
): UpdateRecord[] {
  return [{ at: new Date().toISOString(), ...entry }, ...log.history]
}

/**
 * After an update the owner made or agreed to: what it did. The image they
 * moved off is not brought back by itself, and one that did not come up
 * (`failure`, as it was said) is held, so that it is not tried again by
 * itself either.
 */
export async function recordOwnUpdate(
  ctx: VaultContext,
  id: string,
  entry: Omit<UpdateRecord, "at">,
  failure?: string,
): Promise<void> {
  const now = new Date().toISOString()

  await changeLog(ctx, id, (log) => ({
    history: recorded(log, entry),
    ...(entry.outcome === "updated"
      ? {
          problem: null,
          held: {
            image: entry.from,
            kind: "replaced" as const,
            reason: "You updated to another image since.",
            detail: null,
            since: now,
            at: now,
          },
        }
      : // One they moved off stays so: the log holds a single image.
        log.held?.kind === "replaced" && log.held.image !== entry.to
        ? {}
        : {
            held: holdImage(log, {
              image: entry.to,
              kind: "failed",
              reason: failedReason(entry.outcome === "restored"),
              detail: failure,
            }),
          }),
  }))
}

/** Why an image that was tried is held. */
export function failedReason(restored: boolean): string {
  return restored
    ? "It did not come up healthy, so the service runs the image from before. PCP does not try it again by itself."
    : "It did not come up healthy, and the image from before did not either: look at the service."
}

/** Checks a choice against the service it is for. */
export function checkChoice(
  loaded: Pick<LoadedService, "definition" | "server">,
  given: unknown,
): AutoUpdateChoice {
  const { definition, server } = loaded

  if (definition.build || !definition.image) {
    throw invalid(
      `${server.name} is built from a repository on its SSH server: there is no published image to update it from.`,
    )
  }

  const parsed = ImageTrustSchema.safeParse(given)

  if (!parsed.success) {
    throw invalid(parsed.error.issues[0]!.message)
  }

  if (
    imageRepository(parsed.data.image) !== imageRepository(definition.image)
  ) {
    throw invalid(
      `${server.name} runs ${imageRepository(definition.image)}: follow a tag of that image, not ${parsed.data.image}.`,
    )
  }

  return { ...parsed.data, paused: false }
}

/**
 * Writes the owner's choice, or takes it away (null). What was held under
 * another choice is looked at anew.
 */
export async function writeChoice(
  ctx: VaultContext,
  id: string,
  choice: AutoUpdateChoice | null,
): Promise<void> {
  const before = (await readUpdates(ctx, id)).choice
  const sealed = choice ? seal(ctx, id, "choice", choice) : null

  await db().serviceUpdates.upsert({
    where: { serverId: id },
    create: { serverId: id, choice: sealed },
    update: { choice: sealed },
  })

  if (trustOf(before) !== trustOf(choice)) {
    await changeLog(ctx, id, () => ({ held: null, problem: null, built: null }))
  }
}

/** A choice without its pause, to compare. */
function trustOf(choice: AutoUpdateChoice | null): string {
  return canonicalJson(choice && { ...choice, paused: false })
}

export function sameChoice(
  a: AutoUpdateChoice | null,
  b: AutoUpdateChoice | null,
): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

// ---- Looking for a new image -------------------------------------------------

/** What an image asks for that the one running did not; empty: nothing. */
export function addedNeeds(
  before: ImageConfig,
  after: ImageConfig,
  definition: Pick<LoadedService["definition"], "ports" | "volumes">,
): string[] {
  const published = definition.ports.map((port) => String(port.container))
  const root = (user: string) => /^(?:root|0+)?(?::|$)/.test(user)

  return [
    ...after.ports
      .filter(
        (port) =>
          !before.ports.includes(port) &&
          !published.includes(port.replace(/\/tcp$/, "")),
      )
      .map((port) => `port ${port}`),
    ...after.volumes
      .filter(
        (path) =>
          !before.volumes.includes(path) &&
          !definition.volumes.some((volume) => pathWithin(path, volume.path)),
      )
      .map((path) => `a volume at ${path}`),
    ...(root(after.user) && !root(before.user) ? ["to run as root"] : []),
  ]
}

/** What a look came to, and why nothing was deployed when nothing was. */
export type UpdateLook =
  | { did: "updated"; from: string; to: string; tag: string }
  /** The newest of the tag runs already. */
  | { did: "current"; running: string; tag: string }
  /** `now`: held by this look; else by an earlier one, and still the newest. */
  | { did: "held"; held: HeldImage; now: boolean; tag: string }
  | { did: "failed"; message: string }
  /** Nothing to look at: off, paused, not running, or not the image named. */
  | { did: "skipped" }
  /** Another look at this service is under way. */
  | { did: "busy" }
  /** An assistant had it looked at a moment ago. */
  | { did: "too_soon"; waitMs: number }

export type Look =
  | { found: "current" }
  /** The tag's newest is another image than the one named. */
  | { found: "other" }
  /** Held before for good, and still the newest. */
  | { found: "held" }
  | {
      found: "hold"
      image: string
      kind: HeldKind
      reason: string
      detail?: string
    }
  | { found: "deploy"; image: string; run: number | null }

/**
 * Looks at the newest image of the tag the owner chose, changing nothing
 * that runs: resolved, its provenance checked, pulled by its digest and
 * compared with the image that runs. With `named`, only while that is the
 * tag's newest. Throws EngineError when that could not be done.
 */
export async function lookForImage(
  loaded: LoadedService,
  host: ServiceHost,
  running: string,
  choice: AutoUpdateChoice,
  log: UpdateLog,
  named?: string,
): Promise<Look> {
  const { engine, definition } = loaded

  if (imageRepository(choice.image) !== imageRepository(running)) {
    throw new EngineError(
      `${loaded.server.name} runs another image than ${choice.image} now: choose again what it updates to.`,
    )
  }

  const candidates = await resolveDigests(host, engine, choice.image)

  if (named !== undefined && !candidates.includes(named)) {
    return { found: "other" }
  }

  if (candidates.includes(running)) {
    return { found: "current" }
  }

  if (
    log.held &&
    log.held.kind !== "unverified" &&
    candidates.includes(log.held.image)
  ) {
    return { found: "held" }
  }

  let passed: { image: string; run: number | null } | null = null
  let refused = ""

  for (const image of candidates) {
    try {
      const { run } = await verifyProvenance(host, engine, image, choice)
      passed = { image, run }
      break
    } catch (error) {
      if (!(error instanceof ProvenanceError)) {
        throw error
      }
      refused ||= error.message
    }
  }

  if (!passed) {
    return {
      found: "hold",
      image: candidates[0]!,
      kind: "unverified",
      reason: `It has no signed provenance from ${choice.workflow} of ${choice.repository} for ${choice.ref}. The workflow makes one with GitHub's actions/attest-build-provenance and push-to-registry: true.`,
      detail: refused,
    }
  }

  const { image, run } = passed
  const ran =
    log.built?.image === running
      ? log.built.run
      : await verifyProvenance(host, engine, running, choice).then(
          (built) => built.run,
          () => null,
        )

  if (run !== null && ran !== null && run < ran) {
    return {
      found: "hold",
      image,
      kind: "older",
      reason: `It was built before the image that runs: ${choice.image} was moved back.`,
    }
  }

  await pullImage(host, engine, image)
  const needs = addedNeeds(
    await imageConfig(host, engine, running),
    await imageConfig(host, engine, image),
    definition,
  )

  return needs.length > 0
    ? {
        found: "hold",
        image,
        kind: "needs",
        reason: `It asks for what the image that runs does not: ${needs.join(", ")}.`,
      }
    : { found: "deploy", image, run }
}

/** The image held, since when the first time. */
export function holdImage(
  log: UpdateLog,
  {
    image,
    kind,
    reason,
    detail,
  }: { image: string; kind: HeldKind; reason: string; detail?: string },
): HeldImage {
  const now = new Date().toISOString()
  const same = log.held?.image === image && log.held.kind === kind

  return {
    image,
    kind,
    reason: reason.slice(0, MAX_UPDATE_REASON_CHARS),
    detail: detail?.slice(0, 4 * MAX_UPDATE_REASON_CHARS) || null,
    since: same ? log.held!.since : now,
    at: now,
  }
}

// ---- For the owner -----------------------------------------------------------

export type UpdatesView = {
  choice: AutoUpdateChoice | null
  /** Null for one built on its SSH server, which follows no tag. */
  image: string | null
  held: HeldImage | null
  problem: UpdateLog["problem"]
  checkedAt: string | null
  history: UpdateRecord[]
}

export async function updatesView(loaded: LoadedService): Promise<UpdatesView> {
  const { choice, log } = await readUpdates(loaded.ctx, loaded.server.id)

  return {
    choice,
    image:
      loaded.definition.build || !loaded.definition.image
        ? null
        : (loaded.definition.source ??
          `${imageRepository(loaded.definition.image)}:latest`),
    held: choice && log.held?.kind !== "replaced" ? log.held : null,
    problem: choice ? log.problem : null,
    checkedAt: choice ? log.checkedAt : null,
    history: log.history,
  }
}

/**
 * The bell's lines: images held for the owner. One whose provenance is
 * missing only once found so twice, since a workflow signs an image a
 * moment after it pushed it.
 */
export async function updateNotices(ctx: VaultContext): Promise<OwnerNotice[]> {
  const rows = await db().serviceUpdates.findMany({
    where: {
      choice: { not: null },
      log: { not: null },
      server: { vaultId: ctx.vaultId },
    },
    include: { server: { select: SERVER_META_SELECT } },
  })

  return rows.flatMap((row) => {
    const { choice, log } = readRow(ctx, row.serverId, row)
    const { held } = log

    return !choice ||
      choice.paused ||
      !held ||
      held.kind === "replaced" ||
      (held.kind === "unverified" && held.since === held.at)
      ? []
      : [
          {
            id: `services:${row.serverId}`,
            kind: "services" as const,
            title:
              held.kind === "failed"
                ? `${serverName(ctx, row.server)} could not be updated`
                : `${serverName(ctx, row.server)} has a new image PCP did not deploy`,
            href: `/servers/${row.serverId}#automatic-updates`,
            detail: "See why, and run it or not",
          },
        ]
  })
}

// ---- Proposed by an assistant ------------------------------------------------

export type AutomaticUpdatesArg = {
  state: "on" | "paused" | "off"
  image?: string
  repository?: string
  workflow?: string
  ref?: string
}

/** What a service does with new images, asked on its own. */
export type ServiceAutoAsk = {
  action: "automatic"
  serviceId: string
  name: string
  slug: string
  /** The choice as it would be; null: every update asks. */
  set: AutoUpdateChoice | null
  /** The choice and the image when asked. */
  basis: string
  shown: ServiceSettingsAsk["shown"]
}

export function isServiceAuto(input: unknown): input is ServiceAutoAsk {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as { action?: unknown }).action === "automatic"
  )
}

function autoBasis(
  loaded: LoadedService,
  choice: AutoUpdateChoice | null,
): string {
  return sha256Hex(
    canonicalJson({
      choice,
      image: imageRepository(loaded.definition.image ?? ""),
      // What each new image gets, which the request shows.
      ...(loaded.folders.folders.length > 0 ? { folders: loaded.folders } : {}),
    }),
  )
}

/** What the owner agrees to, for the request. */
function choiceLines(choice: AutoUpdateChoice): string[] {
  return [
    `Image followed: ${choice.image}`,
    `Built by: ${choice.workflow} of github.com/${choice.repository}`,
    `For: ${choice.ref}`,
  ]
}

/**
 * The request to let PCP update a service by itself, to pause that or to
 * end it; null when it is that way already.
 */
export async function prepareServiceAuto(
  ctx: VaultContext,
  serviceId: string,
  {
    automatic_updates: asked,
    reason: said,
    server: _,
    ...rest
  }: ServiceSettingsArgs,
): Promise<ServiceAutoAsk | null> {
  if (!asked || Object.values(rest).some((value) => value !== undefined)) {
    throw invalid(
      "automatic_updates is asked on its own: propose the other changes in a call of their own.",
    )
  }

  const reason = checkReason(said)
  const loaded = await loadService(ctx, serviceId)
  const { name, slug } = loaded.server
  const { choice: before } = await readUpdates(ctx, serviceId)
  const { state, ...named } = asked
  const names = Object.values(named).some((value) => value !== undefined)
  let set: AutoUpdateChoice | null = null

  if (state === "on") {
    requireChangeable(loaded)

    if (!names && !before) {
      throw invalid(
        "Name the image (repository:tag), the GitHub repository, its workflow and the ref it is released from.",
      )
    }

    set = checkChoice(loaded, {
      ...before,
      ...Object.fromEntries(
        Object.entries(named).filter(([, value]) => value !== undefined),
      ),
    })
  } else if (names) {
    throw invalid(`Nothing else is named with ${state}.`)
  } else if (state === "paused" && before) {
    set = { ...before, paused: true }
  }

  if (sameChoice(set, before)) {
    return null
  }

  const siblings = await siblingInstances(ctx, serviceId)
  const own = siblings.length
    ? [
        `It shares its definition with ${siblings.map((each) => each.name).join(", ")}: an update pins the new image there too, for when each is made again`,
      ]
    : []
  const lines =
    set && !set.paused
      ? [
          ...choiceLines(set),
          ...(before ? ["In place of:", ...choiceLines(before)] : []),
          `Each new image of it that this workflow signed is then deployed without asking you. PCP looks when it is used, at most every 15 minutes, or at once when an assistant you allow the service's update tool asks, and checks the signature with cosign's own image on ${loaded.host!.name}`,
          "One that is not signed so, is older, or asks for another port, volume or root is not deployed: PCP tells you in the bell",
          "One that does not come up healthy is taken back to the image from before; its volumes stay as the new one left them",
          ...(loaded.folders.folders.length > 0
            ? [
                `Each new image gets the folders of ${loaded.host!.name} you gave the service, and no other: ${foldersWords(loaded.folders)}`,
              ]
            : []),
          "You can pause or end this on the service's page",
          ...own,
        ]
      : [
          set
            ? "PCP deploys no new image by itself until you turn it on again"
            : "Every new image asks you again",
          "The service runs on as it is",
        ]

  return {
    action: "automatic",
    serviceId,
    name,
    slug,
    set,
    basis: autoBasis(loaded, before),
    shown: {
      title:
        set && !set.paused
          ? `Let PCP update ${name} by itself?`
          : `${set ? "Pause" : "Turn off"} ${name}'s automatic updates?`,
      lines: [...lines, `The assistant says: ${reason}`],
      ownerOnly: own,
      warning:
        set && !set.paused
          ? `Whoever can push to ${set.ref} of ${set.repository} decides what runs in ${name}. Only agree if you trust all of them.`
          : `New images of ${name} wait for you.`,
      full: null,
    },
  }
}

/** The owner said yes: exactly the choice they were shown. */
export async function applyServiceAuto(
  ctx: VaultContext,
  ask: ServiceAutoAsk,
): Promise<string> {
  const loaded = await loadService(ctx, ask.serviceId)
  const { choice } = await readUpdates(ctx, ask.serviceId)

  if (autoBasis(loaded, choice) !== ask.basis) {
    throw new PcpError(
      "state",
      `${ask.name}'s automatic updates changed since this was asked, so nothing was changed. The assistant can ask again.`,
    )
  }

  await writeChoice(ctx, ask.serviceId, ask.set)

  return !ask.set
    ? `${ask.name} (${ask.slug}) no longer updates by itself: every update asks the owner.`
    : ask.set.paused
      ? `${ask.name}'s (${ask.slug}) automatic updates are paused.`
      : `${ask.name} (${ask.slug}) updates by itself now, to images of ${ask.set.image} built by ${ask.set.workflow} of ${ask.set.repository} for ${ask.set.ref}. get_service says what was deployed or held.`
}

/**
 * What get_service says of it, without what a container wrote: `problem`
 * is of a look that ended before the container was touched.
 */
export async function updatesForAssistant(loaded: LoadedService) {
  const view = await updatesView(loaded)

  return {
    automatic_updates: view.choice
      ? {
          state: view.choice.paused ? ("paused" as const) : ("on" as const),
          image: view.choice.image,
          repository: view.choice.repository,
          workflow: view.choice.workflow,
          ref: view.choice.ref,
          last_checked: view.checkedAt,
          // Why the last look could not be finished; null when it was.
          problem: view.problem && {
            at: view.problem.at,
            message: view.problem.message.slice(0, MAX_UPDATE_REASON_CHARS),
          },
          held: view.held
            ? { image: view.held.image, reason: view.held.reason }
            : null,
        }
      : { state: "off" as const },
    update_history: view.history,
  }
}
