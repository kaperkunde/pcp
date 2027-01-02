import { db } from "../db"
import { PcpError } from "../errors"
import { makeRedactor } from "../openapi/redact"
import { findServer, writeServer, type OpenServer } from "../server-meta"
import {
  besideName,
  mainName,
  tunnelAddress,
  type ServiceDefinition,
  type ServicePublish,
} from "./definition"
import {
  containerAction,
  inspectContainer,
  memoryRoom,
  removeContainer,
  renameContainer,
  runPublished,
} from "./engine"
import {
  BESIDE_DRAIN_MS,
  BESIDE_QUIET_MS,
  BESIDE_STEADY_MS,
  BESIDE_STOP_GRACE_SECONDS,
  HEALTH_INTERVAL_MS,
  HEALTH_WAIT_MS,
} from "./limits"
import { forgetMovedPorts, notePortsGone, notePortsMoved } from "./moved-ports"
import { sealedServiceOwn } from "./own-values"
import { publicationFollower, serviceBasis } from "./publication"
import {
  engineCall,
  ensureImage,
  loadService,
  logExcerpt,
  lookAtFolders,
  movedAddresses,
  ownPart,
  runsBeside,
  serviceStatusOn,
  waitHealthy,
  writeServiceDefinition,
  type LoadedService,
  type ServiceAccess,
  type ServiceStatus,
} from "./services"

/**
 * An update that never takes the service away: the new container is started
 * beside the old one, on free ports of its own, and only once it works does
 * everything PCP knows of the service move to it in one transaction (its
 * container, its ports, the definition's image, the address of what it
 * registered, its public address). What was under way on the old one
 * finishes, within a bound; then that one is stopped and removed, and the
 * new one takes its name.
 *
 * Only where two of them at once cannot be in each other's way
 * (services.ts `runsBeside`): a volume or a folder it writes would have two writers, a
 * host port the owner named can be held by one only and is never moved, and
 * one that publishes nothing has no caller to keep waiting and would only
 * do its work twice. Every other service is stopped first, as ever
 * (upstream.ts changeAndRemake).
 *
 * Until the transaction the service's rows are untouched, and after it they
 * are all the new container's: a PCP that stops at any point leaves one
 * container serving, and at most one more, found by its name
 * (`besideName`) and its label, which `settleBeside` takes away later.
 */

/** The new container did not work: it is gone, and the old one never stopped. */
export class BesideFailed extends PcpError {}

export type BesideOutcome =
  | { status: ServiceStatus; image: string }
  /** Not this time; nothing was changed. `note` says why, if it is news. */
  | { status: null; note: string | null }

const NOT_BESIDE: BesideOutcome = { status: null, note: null }

/** Updates a service to a definition whose image may be another. */
export async function updateBeside(
  before: LoadedService,
  wanted: ServiceDefinition,
  access: ServiceAccess,
): Promise<BesideOutcome> {
  const { ctx, engine } = before
  const { host } = access
  const { id } = before.server

  if (!runsBeside(before, wanted) || !access.readTrial || !access.identityOf) {
    return NOT_BESIDE
  }

  const registered = before.spec.registeredId
    ? await findServer(ctx, { id: before.spec.registeredId })
    : null

  if (
    (registered && !sendsSameHeader(before, registered)) ||
    (await settleBeside(before, access).catch(() => "taken")) !== "clear"
  ) {
    return NOT_BESIDE
  }

  const old = before.spec.containerName
  const running = await engineCall(() =>
    inspectContainer(host, engine, old, access.env.redact),
  )

  if (running.state !== "running" || running.serviceLabel !== id) {
    return NOT_BESIDE
  }

  const asItWas = await snapshot(id)
  const definition = {
    ...wanted,
    image: await engineCall(() => ensureImage(host, engine, wanted)),
  }
  await lookAtFolders({ ...before, definition }, access)

  const room = await memoryRoom(host, engine, old).catch(() => null)

  if (room && room.used > room.free) {
    return {
      status: null,
      note: `${host.name} has too little free memory to run two of it at once, so PCP stopped the old container before it started the new one.`,
    }
  }

  const beside = besideName(old)
  let trial: LoadedService
  let moving = false

  try {
    const publish = await engineCall(() =>
      runPublished(
        host,
        engine,
        {
          serviceId: id,
          containerName: beside,
          definition,
          publish: {
            address: before.ask.address,
            ports: before.ask.ports.map(({ container }) => ({ container })),
          },
          folders: before.folders,
        },
        access.env,
      ),
    )
    trial = {
      ...before,
      definition,
      publish,
      ask: publish,
      spec: { ...before.spec, containerName: beside },
    }

    await proveWorks(trial, before.publish, registered, access)

    // From here on a caller that read the old port is led to the new one.
    notePortsMoved(id, before.publish, publish)
    moving = true
    await moveTo(trial, before.publish, registered, asItWas, access)
  } catch (error) {
    if (moving) {
      forgetMovedPorts(id)
    }

    throw await takeBack(before, beside, access, error)
  }

  const readNote = (await access.afterRemake?.(trial)) ?? null
  const left = await retire(before, trial, access)
  const status = await serviceStatusOn(trial, access)
  const note = [readNote, left].filter(Boolean).join(" ")

  return {
    status: note ? { ...status, note } : status,
    image: trial.definition.image ?? "",
  }
}

/**
 * Whether the server it registered sends the header the definition names
 * already. One that is to send another would fail at one of the two
 * containers, so it gets it from a remake (services.ts followRegisteredAuth).
 */
export function sendsSameHeader(
  { definition: { registers }, env }: LoadedService,
  server: OpenServer,
): boolean {
  const auth = registers.kind === "mcp" ? registers.auth : undefined

  return (
    !auth ||
    !env[auth.env] ||
    (server.authType !== "none" && server.authType !== "header") ||
    (server.authType === "header" &&
      server.authHeaderName === auth.header &&
      server.authValueTemplate === auth.template &&
      server.authSecretId === env[auth.env])
  )
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits for the new container to be healthy and for what it registered to
 * be read from it, when it could be from the old one. One with neither a
 * health check nor anything to read has to stay up for a while.
 */
async function proveWorks(
  trial: LoadedService,
  before: ServicePublish,
  registered: OpenServer | null,
  access: ServiceAccess,
): Promise<void> {
  const { host } = access
  const { containerName } = trial.spec
  const { waitMs, intervalMs } = access.timing ?? {
    waitMs: HEALTH_WAIT_MS,
    intervalMs: HEALTH_INTERVAL_MS,
  }
  const deadline = Date.now() + waitMs
  const health = await waitHealthy(
    host,
    trial.engine,
    containerName,
    trial,
    access,
  )

  if (!health.ok) {
    throw new PcpError(
      "upstream",
      `it did not become healthy: ${health.detail}`,
    )
  }

  if (registered?.enabled && registered.status === "ok") {
    const moved = {
      ...registered,
      ...movedAddresses(trial, before, registered),
    }

    for (;;) {
      try {
        await access.readTrial!(trial, moved)
        return
      } catch (error) {
        // Running is not listening yet, for one with no health check.
        if (health.checked || Date.now() + intervalMs > deadline) {
          throw new PcpError(
            "upstream",
            `it ran, but PCP could not read its tools: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      await pause(intervalMs)
    }
  }

  if (!health.checked) {
    const look = () =>
      engineCall(() =>
        inspectContainer(host, trial.engine, containerName, access.env.redact),
      )
    const first = await look()
    await pause(Math.min(BESIDE_STEADY_MS, waitMs))
    const later = await look()

    if (later.state !== "running" || later.startedAt !== first.startedAt) {
      throw new PcpError("upstream", "it did not stay up")
    }
  }
}

/** The service's rows, to see whether anything changed them since. */
export async function snapshot(
  id: string,
  client: Parameters<typeof serviceBasis>[1] = db(),
): Promise<string> {
  const row = await client.serviceSpec.findUnique({
    where: { serverId: id },
    select: { intendedState: true, env: true, registeredId: true },
  })

  return JSON.stringify([row, await serviceBasis(id, client)])
}

/**
 * Makes the new container the service's, in one transaction, while the
 * service is as it was when the update began: an assistant's stop or the
 * owner's change meanwhile wins.
 */
async function moveTo(
  trial: LoadedService,
  before: ServicePublish,
  registered: OpenServer | null,
  asItWas: string,
  { identityOf }: ServiceAccess,
): Promise<void> {
  const { ctx } = trial
  const { id, name } = trial.server
  const follow = await publicationFollower(trial, identityOf!)

  await writeServiceDefinition(ctx, id, trial.definition, (data) =>
    db().$transaction(async (tx) => {
      if ((await snapshot(id, tx)) !== asItWas) {
        throw new PcpError("state", `${name} was stopped or changed meanwhile`)
      }

      await tx.serviceSpec.update({
        where: { serverId: id },
        data: { ...data, ...sealedServiceOwn(ctx, id, ownPart(trial)) },
      })

      if (registered) {
        // As it is now: the owner may have moved it meanwhile.
        const now = await findServer(ctx, { id: registered.id }, tx)

        if (now) {
          await writeServer(ctx, now.id, movedAddresses(trial, before, now), tx)
        }
      }

      await follow(tx)
    }),
  )
}

/** Takes the new container out again and says what it did. */
async function takeBack(
  before: LoadedService,
  beside: string,
  access: ServiceAccess,
  error: unknown,
): Promise<BesideFailed> {
  const { host } = access
  const { engine, server } = before
  const { exitCode } = await inspectContainer(
    host,
    engine,
    beside,
    access.env.redact,
  ).catch(() => ({ exitCode: null }))
  const lines = await logExcerpt(host, engine, beside, access.env.redact)
  const left = await removeContainer(host, engine, beside).then(
    () => "",
    (removal: unknown) =>
      ` PCP could not take the new one out again (${removal instanceof Error ? removal.message : String(removal)}); it tries again later.`,
  )
  // 137: killed, which the machine does to a program it has no memory for.
  const memory =
    exitCode === 137
      ? ` It was killed, maybe for lack of memory on ${host.name} while two of it ran: stop the service before you update it, and only one runs at a time.`
      : ""
  const why = makeRedactor(access.env.redact).text(
    `${error instanceof Error ? error.message : String(error)}${lines}`,
  )

  return new BesideFailed(
    error instanceof PcpError ? error.code : "upstream",
    `${server.name} was not updated. PCP started the new container beside the one that runs, which went on as before and still does.${left}${memory}\nWhat stopped the new one: ${why}`.slice(
      0,
      4000,
    ),
  )
}

/**
 * Lets what is under way on the old container finish, then takes it away
 * and gives the new one its name. The update is made by now, so what does
 * not work here is said, and done by a later settleBeside.
 */
async function retire(
  before: LoadedService,
  trial: LoadedService,
  access: ServiceAccess,
): Promise<string | null> {
  const { host } = access
  const { engine } = before
  const old = before.spec.containerName

  await drained(before.publish, access)
  notePortsGone(before.server.id, before.publish)

  try {
    await containerAction(
      host,
      engine,
      old,
      "stop",
      BESIDE_STOP_GRACE_SECONDS,
    ).catch(() => {})
    await removeContainer(host, engine, old)
    await takeMainName(trial, access)
    return null
  } catch (error) {
    return `The new container serves, but PCP could not tidy up after the old one and tries again later: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** Waits, bounded, until nothing has been open to these ports for a moment. */
async function drained(
  publish: ServicePublish,
  { channelsTo, timing }: ServiceAccess,
): Promise<void> {
  const address = tunnelAddress(publish)
  const until = Date.now() + (timing?.drainMs ?? BESIDE_DRAIN_MS)
  let quietSince = Date.now()

  while (Date.now() < until && Date.now() - quietSince < BESIDE_QUIET_MS) {
    if (
      publish.ports.some(({ host }) => (channelsTo?.(address, host) ?? 0) > 0)
    ) {
      quietSince = Date.now()
    }

    await pause(50)
  }
}

/** The container gets the service's own name back, on the host and in PCP. */
async function takeMainName(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<void> {
  const name = loaded.spec.containerName
  const main = mainName(name)

  if (name !== main) {
    await engineCall(() =>
      renameContainer(access.host, loaded.engine, name, main),
    )
    await writeName(loaded, main, access)
  }
}

async function writeName(
  loaded: LoadedService,
  containerName: string,
  { identityOf }: ServiceAccess,
): Promise<void> {
  const { ctx } = loaded
  const { id } = loaded.server
  // As its rows are now: the owner may have saved its settings meanwhile.
  const now = await loadService(ctx, id)
  const follow = identityOf
    ? await publicationFollower(now, identityOf)
    : async () => {}

  await db().$transaction(async (tx) => {
    await tx.serviceSpec.update({
      where: { serverId: id },
      data: sealedServiceOwn(ctx, id, ownPart(now, { containerName })),
    })
    await follow(tx)
  })
  loaded.spec.containerName = containerName
}

/**
 * Finishes what an update left when PCP stopped in the middle of it, or the
 * engine refused: the container that is not the service's is removed, and
 * the one that is has the service's name. Only in the service's turn, where
 * no update is under way. "taken": another's container has the name.
 */
export async function settleBeside(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<"clear" | "taken"> {
  const { host } = access
  const { id } = loaded.server
  const name = loaded.spec.containerName
  const other = besideName(name)
  const look = (each: string) =>
    engineCall(() =>
      inspectContainer(host, loaded.engine, each, access.env.redact),
    )
  const found = await look(other)

  if (found.state !== "missing" && found.serviceLabel !== id) {
    return "taken"
  }

  if (found.state !== "missing") {
    // PCP stopped between the new name on the host and the one in its rows.
    if (other === mainName(name) && (await look(name)).state === "missing") {
      await writeName(loaded, other, access)
      return "clear"
    }

    await engineCall(() => removeContainer(host, loaded.engine, other))
  }

  await takeMainName(loaded, access)
  return "clear"
}
