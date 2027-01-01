import { hkdfSync } from "node:crypto"
import { Readable } from "node:stream"
import type { ReadableStream as NodeWebStream } from "node:stream/web"

import type { Prisma } from "@/lib/generated/prisma/client"

import type { VaultContext } from "../context"
import {
  asBytes,
  decryptString,
  encryptString,
  randomSecret,
  sha256Hex,
} from "../crypto"
import { db } from "../db"
import { featureOn } from "../edition"
import { invalid } from "../errors"
import { newId } from "../ids"
import { send } from "../openapi/transport"
import { PAGE_CSP } from "../pages/pages"
import { findServer } from "../server-meta"
import { openChannel, type SshIdentity, type SshTarget } from "../ssh/client"
import { sshTarget } from "../ssh/hosts"
import {
  registerAuth,
  serviceOrigin,
  tunnelAddress,
  type ServiceDefinition,
} from "./definition"
import {
  MAX_PUBLIC_REQUESTS,
  MAX_PUBLIC_REQUESTS_PER_SERVICE,
  PUBLIC_RECHECK_MS,
  PUBLIC_RETRY_SECONDS,
} from "./limits"
import { loadService, type LoadedService } from "./services"

/**
 * A service's public address: `<PCP's address>/services/<secret>/…`, where
 * anyone who has it reaches the service as it is, through PCP and the SSH
 * connection, so a service on a machine behind NAT needs no port of its own
 * open. Off until the owner turns it on for that service.
 *
 * What it is not: a way into PCP. A request is passed to one port of one
 * service and nothing else. PCP adds no secret, checks no level, asks nobody
 * and reads no message: the service itself says who may use it.
 *
 * - The address's random secret is the credential, as a file link's is
 *   (file-links.ts). A request from outside brings no key of the vault's, and
 *   PCP keeps none, so what PCP needs to reach that service (the SSH server,
 *   its pinned host key, PCP's key for it, the port) is sealed under a key
 *   derived from that secret. The database alone opens nothing, and the
 *   address opens nothing of the vault but this.
 * - What is sealed is true only of the service as it was. `basis` is a hash
 *   of the rows it was made from, as they are stored: a request compares it
 *   without a key, and a service whose port moved answers nothing until a
 *   request with the vault's key seals it again (upstream.ts
 *   sealPublications), so the address never leads to whatever has the
 *   old port now.
 * - The service's pages have PCP's own host. Every answer carries the
 *   sandbox published pages have (PAGE_CSP), so its scripts are never PCP's;
 *   cookies go neither way.
 * - Turning it off deletes the row and ends what is under way. Turned on
 *   again, it is another address.
 */

/** Where public addresses are: app/services/[secret]/[[...path]]/route.ts. */
export const PUBLIC_SERVICE_PATH = "/services"

/** What randomSecret() makes: 32 bytes in base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/

/** Everything PCP needs to reach the service, sealed under the address. */
export type PublicationTarget = {
  /** The SSH server's row, which names its pooled connection. */
  hostId: string
  ssh: SshTarget
  privateKey: string
  /** Where the SSH server reaches the service's published port. */
  address: string
  port: number
  origin: string
}

function publicationKey(secret: string, id: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.alloc(0),
      `pcp service address:${id}`,
      32,
    ),
  )
}

const secretAad = (id: string) => `service_publication:${id}`
const targetAad = (id: string) => `service_publication_target:${id}`

/**
 * The one port a public address leads to: the one of what the service
 * registers, else of its health check, else its first.
 */
export function publicPort(definition: ServiceDefinition): number | null {
  const { registers, health, ports } = definition

  return registers.kind === "mcp" || registers.kind === "openapi"
    ? registers.port
    : health.kind === "http"
      ? health.port
      : (ports[0]?.container ?? null)
}

/** The path a client uses under the address: the MCP endpoint, the API's base. */
function clientPath({ registers }: ServiceDefinition): string {
  return registers.kind === "mcp"
    ? registers.path
    : registers.kind === "openapi"
      ? registers.basePath
      : "/"
}

/** Whether a client has to sign in, as far as the definition says. */
export function publicAuthWords(definition: ServiceDefinition): string {
  const auth = registerAuth(definition.registers)

  return auth
    ? `It is set up to ask for a secret (${auth.header}). PCP sends that only with its own calls: whoever uses the public address brings their own`
    : "Its definition names no sign-in. Unless the service asks for one itself, everyone with the address can use all of it"
}

/** What the columns say that a sealed target was made from; no key needed. */
type BasisRow = {
  hostId: string | null
  sealedDefinition: Uint8Array | null
  plainDefinition: string
  sealedOwn: Uint8Array | null
  plainPublish: string
  host: {
    authSecretId: string | null
    authSecret: { ciphertext: Uint8Array } | null
  } | null
}

const BASIS_SELECT = {
  hostId: true,
  sealedDefinition: true,
  plainDefinition: true,
  sealedOwn: true,
  plainPublish: true,
  host: {
    select: {
      authSecretId: true,
      authSecret: { select: { ciphertext: true } },
    },
  },
} as const

function publicationBasis(row: BasisRow): string {
  const hex = (bytes: Uint8Array | null | undefined) =>
    bytes ? Buffer.from(bytes).toString("hex") : null

  return sha256Hex(
    JSON.stringify([
      row.hostId,
      hex(row.sealedDefinition),
      row.plainDefinition,
      hex(row.sealedOwn),
      row.plainPublish,
      row.host?.authSecretId ?? null,
      hex(row.host?.authSecret?.ciphertext),
    ]),
  )
}

/** Hands over PCP's key for an SSH server; upstream.ts, which decrypts it. */
export type IdentityOf = (
  host: NonNullable<LoadedService["host"]>,
) => Promise<SshIdentity>

/** Where the service is now; null when PCP could not reach it there. */
async function targetOf(
  loaded: LoadedService,
  identityOf: IdentityOf,
): Promise<PublicationTarget | null> {
  const port = publicPort(loaded.definition)
  const published = loaded.publish.ports.find(
    (entry) => entry.container === port,
  )

  if (
    !loaded.host ||
    loaded.failure ||
    loaded.definition.registers.kind === "exit" ||
    port === null ||
    !published
  ) {
    return null
  }

  const ssh = sshTarget(loaded.host)

  if (!ssh.hostKey) {
    return null
  }

  return {
    hostId: loaded.host.id,
    ssh,
    privateKey: (await identityOf(loaded.host)).privateKey,
    address: tunnelAddress(loaded.publish),
    port: published.host,
    origin: serviceOrigin(loaded.publish, ssh.host, port, "tunnel")!,
  }
}

/**
 * Seals where the service is now under its address again, while the rows it
 * was read from are still the same.
 */
async function sealTarget(
  ctx: VaultContext,
  serverId: string,
  identityOf: IdentityOf,
): Promise<boolean> {
  const before = await db().serviceSpec.findUnique({
    where: { serverId },
    select: BASIS_SELECT,
  })

  if (!before) {
    return false
  }

  const basis = publicationBasis(before)
  const target = await targetOf(await loadService(ctx, serverId), identityOf)

  if (!target) {
    return false
  }

  return db().$transaction(async (tx) => {
    const [spec, host, row] = await Promise.all([
      tx.serviceSpec.findUnique({ where: { serverId }, select: BASIS_SELECT }),
      findServer(ctx, { id: target.hostId }, tx),
      tx.servicePublication.findUnique({ where: { serverId } }),
    ])

    // Changed meanwhile: whoever changed it is followed by another pass.
    if (
      !spec ||
      !host ||
      !row ||
      publicationBasis(spec) !== basis ||
      JSON.stringify(sshTarget(host)) !== JSON.stringify(target.ssh)
    ) {
      return false
    }

    await writeTarget(ctx, tx, row, basis, target)
    return true
  })
}

async function writeTarget(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  row: { id: string; secret: Uint8Array },
  basis: string,
  target: PublicationTarget,
): Promise<void> {
  const secret = decryptString(
    ctx.dek,
    Buffer.from(row.secret),
    secretAad(row.id),
  )

  await tx.servicePublication.update({
    where: { id: row.id },
    data: {
      basis,
      target: asBytes(
        encryptString(
          publicationKey(secret, row.id),
          JSON.stringify(target),
          targetAad(row.id),
        ),
      ),
    },
  })
}

/** What a service's rows say it is, to see whether they changed since. */
export async function serviceBasis(
  serverId: string,
  client: Prisma.TransactionClient = db(),
): Promise<string | null> {
  const row = await client.serviceSpec.findUnique({
    where: { serverId },
    select: BASIS_SELECT,
  })

  return row && publicationBasis(row)
}

/**
 * For a write of a service's rows that leaves its public address answering:
 * reads where the service is to be (`loaded`) before the transaction; what
 * comes back seals that, called in the transaction after the rows' write.
 */
export async function publicationFollower(
  loaded: LoadedService,
  identityOf: IdentityOf,
): Promise<(tx: Prisma.TransactionClient) => Promise<void>> {
  const serverId = loaded.server.id
  const target = (await isPublished(serverId))
    ? await targetOf(loaded, identityOf)
    : null

  return async (tx) => {
    const row = target
      ? await tx.servicePublication.findUnique({ where: { serverId } })
      : null
    const basis = row ? await serviceBasis(serverId, tx) : null

    if (target && row && basis) {
      await writeTarget(loaded.ctx, tx, row, basis, target)
    }
  }
}

/**
 * Gives the service a public address, or leaves the one it has; the caller
 * (upstream.ts publishService) checked that the owner asked for it.
 */
export async function makePublication(
  ctx: VaultContext,
  loaded: LoadedService,
  identityOf: IdentityOf,
): Promise<void> {
  const serverId = loaded.server.id

  if (publicPort(loaded.definition) === null) {
    throw invalid(
      `${loaded.server.name} publishes no port, so there is nothing to reach at a public address.`,
    )
  }

  if (
    (await db().servicePublication.count({
      where: { serverId, server: { vaultId: ctx.vaultId } },
    })) === 0
  ) {
    const id = newId()
    const secret = randomSecret()

    await db().servicePublication.create({
      data: {
        id,
        serverId,
        secretHash: sha256Hex(secret),
        secret: asBytes(encryptString(ctx.dek, secret, secretAad(id))),
      },
    })
  }

  await sealTarget(ctx, serverId, identityOf)
}

/** Ends a service's public address, and what goes through it now. */
export async function dropPublication(
  ctx: VaultContext,
  serverId: string,
): Promise<boolean> {
  const row = await db().servicePublication.findFirst({
    where: { serverId, server: { vaultId: ctx.vaultId } },
    select: { id: true },
  })

  if (!row) {
    return false
  }

  await db().servicePublication.deleteMany({ where: { id: row.id } })

  for (const open of [...(traffic().get(row.id) ?? [])]) {
    open.abort(new Error("the service's public address was turned off"))
  }

  return true
}

/** Seals again every public address whose service is no longer as sealed. */
export async function sealPublications(
  ctx: VaultContext,
  identityOf: IdentityOf,
): Promise<void> {
  const rows = await db().servicePublication.findMany({
    where: { server: { vaultId: ctx.vaultId } },
    select: {
      serverId: true,
      target: true,
      basis: true,
      server: { select: { serviceSpec: { select: BASIS_SELECT } } },
    },
  })

  for (const { serverId, target, basis, server } of rows) {
    if (
      server.serviceSpec &&
      (!target || publicationBasis(server.serviceSpec) !== basis)
    ) {
      await sealTarget(ctx, serverId, identityOf).catch((error) =>
        console.error("[services] could not renew a public address", error),
      )
    }
  }
}

/** What the owner's page shows of it: the address holds the secret. */
export type PublicationView = {
  /** After PCP's own address: where a client connects. */
  path: string
  port: number
  /** Whether a request to it is passed on now. */
  answers: boolean
}

export async function publicationView(
  loaded: Pick<LoadedService, "ctx" | "server" | "definition">,
): Promise<PublicationView | null> {
  const row = await db().servicePublication.findUnique({
    where: { serverId: loaded.server.id },
  })

  if (!row) {
    return null
  }

  const secret = decryptString(
    loaded.ctx.dek,
    Buffer.from(row.secret),
    secretAad(row.id),
  )

  return {
    path: `${PUBLIC_SERVICE_PATH}/${secret}${clientPath(loaded.definition)}`,
    port: publicPort(loaded.definition) ?? 0,
    answers: (await findPublication(secret)).state === "open",
  }
}

export async function isPublished(serverId: string): Promise<boolean> {
  return (await db().servicePublication.count({ where: { serverId } })) > 0
}

// ---- A request from outside: no session, no token, no key of the vault's ------

type Found =
  | { state: "none" }
  /** Stopped, off, moved or its SSH server gone: there, and not now. */
  | { state: "away" }
  | { state: "open"; id: string; target: PublicationTarget }

async function findPublication(secret: string): Promise<Found> {
  if (!SECRET.test(secret)) {
    return { state: "none" }
  }

  const row = await db().servicePublication.findUnique({
    where: { secretHash: sha256Hex(secret) },
    include: {
      server: {
        select: {
          enabled: true,
          serviceSpec: { select: { ...BASIS_SELECT, intendedState: true } },
        },
      },
    },
  })

  if (!row) {
    return { state: "none" }
  }

  const spec = row.server.serviceSpec

  if (
    !featureOn("services") ||
    !featureOn("ssh") ||
    !row.server.enabled ||
    !row.target ||
    !spec?.hostId ||
    spec.intendedState === "stopped" ||
    publicationBasis(spec) !== row.basis
  ) {
    return { state: "away" }
  }

  return {
    state: "open",
    id: row.id,
    target: JSON.parse(
      decryptString(
        publicationKey(secret, row.id),
        Buffer.from(row.target),
        targetAad(row.id),
      ),
    ) as PublicationTarget,
  }
}

const TRAFFIC = Symbol.for("pcp.services.public")

/**
 * What goes through each public address now, by its row's id. On globalThis:
 * the route and the owner's actions are bundled apart.
 */
function traffic(): Map<string, Set<AbortController>> {
  const holder = globalThis as unknown as {
    [TRAFFIC]?: Map<string, Set<AbortController>>
  }
  return (holder[TRAFFIC] ??= new Map())
}

/** RFC 9110's hop-by-hop headers, which are each connection's own. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]

/** What a request does not take along: PCP's own, and what a client may only claim. */
const NOT_SENT = new Set([
  ...HOP_BY_HOP,
  "host",
  "expect",
  // PCP's session is a cookie of this host.
  "cookie",
  "forwarded",
  "x-real-ip",
])
const NOT_SENT_PREFIX =
  /^(x-forwarded-|x-pcp-|x-middleware-|x-invoke-|x-nextjs-)/

/** What an answer may not set for PCP's host, which other pages have too. */
const NOT_ANSWERED = new Set([
  ...HOP_BY_HOP,
  "set-cookie",
  "set-cookie2",
  "clear-site-data",
  "strict-transport-security",
  "public-key-pins",
  "service-worker-allowed",
  "alt-svc",
  "nel",
  "report-to",
  "reporting-endpoints",
  "content-security-policy",
  "x-frame-options",
])

/** The headers a Connection header names are that connection's too. */
function named(connection: string | null): Set<string> {
  return new Set(
    (connection ?? "").split(",").map((name) => name.trim().toLowerCase()),
  )
}

/**
 * An address the service gave of itself, as a client reaches it: at its own
 * origin (where PCP connects to it) or, for one that heard PCP's name in
 * X-Forwarded-Host, at PCP's, without its path. Any other stays.
 */
function outsideUrl(value: string, origin: string, base: string): string {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return value
  }

  const prefix = new URL(base)

  return url.origin === new URL(origin).origin ||
    (url.origin === prefix.origin && !url.pathname.includes(prefix.pathname))
    ? `${base}${url.pathname}${url.search}${url.hash}`
    : value
}

function outsideLocation(value: string, origin: string, base: string): string {
  const { pathname } = new URL(base)

  if (/^\/(?!\/)/.test(value)) {
    return value === pathname || value.startsWith(`${pathname}/`)
      ? value
      : `${pathname}${value}`
  }

  return outsideUrl(value, origin, base)
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...(status === 503
        ? { "Retry-After": String(PUBLIC_RETRY_SECONDS) }
        : {}),
    },
  })
}

/** The body as the service sends it, `done` called once it is over. */
function watched(
  body: ReadableStream<Uint8Array>,
  done: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done: over, value } = await reader.read()

          if (over) {
            done()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          done()
          controller.error(error)
        }
      },
      async cancel(reason) {
        done()
        await reader.cancel(reason).catch(() => {})
      },
    },
    { highWaterMark: 0 },
  )
}

/**
 * Passes a request from outside to the service behind the address, and its
 * answer back, both as they stream. `path` is the service's own path and
 * query as they came; `publicUrl` is where PCP is reached.
 */
export async function forwardToPublished(
  request: Request,
  {
    secret,
    path,
    publicUrl,
  }: { secret: string; path: string; publicUrl: string },
): Promise<Response> {
  const found = await findPublication(secret)

  if (found.state === "none") {
    return plain(404, "There is nothing here.")
  }

  if (found.state === "away") {
    return plain(503, "This service is not available right now.")
  }

  const { id, target } = found
  const all = traffic()
  const open = all.get(id) ?? new Set()

  if (
    open.size >= MAX_PUBLIC_REQUESTS_PER_SERVICE ||
    [...all.values()].reduce((sum, { size }) => sum + size, 0) >=
      MAX_PUBLIC_REQUESTS
  ) {
    return plain(503, "This service is busy. Try again in a moment.")
  }

  const base = `${publicUrl.replace(/\/+$/, "")}${PUBLIC_SERVICE_PATH}/${secret}`
  const { host, protocol, pathname: prefix } = new URL(base)
  const abort = new AbortController()
  const gone = () => abort.abort(new Error("the client went away"))
  // A stream may be open for days: it ends once the address does, whatever
  // ended it (the service stopped, moved or removed, a restore).
  const recheck = setInterval(() => {
    findPublication(secret).then(
      ({ state }) => {
        if (state !== "open") {
          abort.abort(new Error("the service is no longer public"))
        }
      },
      () => {},
    )
  }, PUBLIC_RECHECK_MS)
  recheck.unref()

  let over = false
  const done = () => {
    if (over) return
    over = true
    clearInterval(recheck)
    request.signal.removeEventListener("abort", gone)
    open.delete(abort)
    if (open.size === 0) all.delete(id)
  }

  // Also for an answer nobody reads any more.
  abort.signal.addEventListener("abort", done, { once: true })
  open.add(abort)
  all.set(id, open)
  request.signal.addEventListener("abort", gone, { once: true })

  try {
    const dropped = named(request.headers.get("connection"))
    const headers: Record<string, string> = {}

    for (const [name, value] of request.headers) {
      if (
        !NOT_SENT.has(name) &&
        !NOT_SENT_PREFIX.test(name) &&
        !dropped.has(name)
      ) {
        headers[name] = value
      }
    }

    const response = await send(
      `${target.origin}${path}`,
      {
        method: request.method,
        headers: {
          ...headers,
          "x-forwarded-host": host,
          "x-forwarded-proto": protocol.replace(":", ""),
          "x-forwarded-prefix": prefix,
        },
        body: request.body
          ? Readable.fromWeb(request.body as NodeWebStream<Uint8Array>)
          : undefined,
        signal: abort.signal,
      },
      {
        // This port and no other, whatever the path says.
        dial: (_host, _port, signal) =>
          openChannel(
            target.hostId,
            target.ssh,
            { privateKey: target.privateKey },
            target.address,
            target.port,
            { signal },
          ),
      },
    )

    const answer = new Headers()
    const own = named(response.headers.get("connection"))

    for (const [name, value] of response.headers) {
      if (NOT_ANSWERED.has(name) || own.has(name)) {
        continue
      }

      answer.append(
        name,
        name === "location"
          ? outsideLocation(value, target.origin, base)
          : name === "www-authenticate"
            ? value.replace(/https?:\/\/[^\s"',<>]+/g, (url) =>
                outsideUrl(url, target.origin, base),
              )
            : value,
      )
    }

    const policy = response.headers.get("content-security-policy")
    answer.set(
      "Content-Security-Policy",
      policy ? `${policy}, ${PAGE_CSP}` : PAGE_CSP,
    )
    answer.set("X-Robots-Tag", "noindex, nofollow")

    if (!response.body || request.method === "HEAD") {
      await response.body?.cancel().catch(() => {})
      done()
    }

    return new Response(over ? null : watched(response.body!, done), {
      status: response.status,
      statusText: response.statusText,
      headers: answer,
    })
  } catch (error) {
    done()
    // Its words may name the SSH server: they are for PCP's own log.
    console.warn(
      "[services] a public request did not get through:",
      error instanceof Error ? error.message : String(error),
    )
    return plain(502, "This service could not be reached.")
  }
}
