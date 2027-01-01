import type { ServicePublish } from "./definition"

/**
 * Where a service's ports went when an update moved it to a new container
 * beside the old one (beside.ts). What is under way holds the port it was
 * given when it began: an address read just before the switch leads to the
 * new container, and a way in kept for longer (search's embeddings) stays on
 * the old one until that is taken away. Kept in this process only: after a
 * restart nothing holds an old port.
 */
type Moved = {
  /** Host ports of containers before, and the container port each led to. */
  before: Map<number, number>
  /** Where each container port is published now. */
  now: Map<number, number>
  /** The old container's ports that lead nowhere any more. */
  gone: Set<number>
}

const MOVED = Symbol.for("pcp.services.moved-ports")

/** On globalThis: the pages and /mcp are bundled apart. */
function moved(): Map<string, Moved> {
  const holder = globalThis as unknown as { [MOVED]?: Map<string, Moved> }
  return (holder[MOVED] ??= new Map())
}

/** The service is moving from one set of ports to another. */
export function notePortsMoved(
  serviceId: string,
  from: ServicePublish,
  to: ServicePublish,
): void {
  const entry = moved().get(serviceId) ?? {
    before: new Map(),
    now: new Map(),
    gone: new Set(),
  }

  for (const { container, host } of from.ports) {
    entry.before.set(host, container)
  }

  for (const { container, host } of to.ports) {
    entry.now.set(container, host)
    entry.before.delete(host)
    entry.gone.delete(host)
  }

  moved().set(serviceId, entry)
}

/** The container behind these ports is about to be taken away. */
export function notePortsGone(serviceId: string, was: ServicePublish): void {
  const entry = moved().get(serviceId)

  for (const { host } of was.ports) {
    entry?.gone.add(host)
  }
}

/** Nothing of before counts: the switch was not made, or another remake was. */
export function forgetMovedPorts(serviceId: string): void {
  moved().delete(serviceId)
}

/**
 * The port to dial for one the caller holds, which may be from before an
 * update: `own` are the ports it knows the service by. Null for a port the
 * service never published.
 */
export function livePort(
  serviceId: string | undefined,
  own: ReadonlySet<number>,
  port: number,
): number | null {
  const entry = serviceId ? moved().get(serviceId) : undefined
  const container = entry?.before.get(port)

  if (own.has(port) && !(container !== undefined && entry!.gone.has(port))) {
    return port
  }

  return container === undefined ? null : (entry!.now.get(container) ?? null)
}
