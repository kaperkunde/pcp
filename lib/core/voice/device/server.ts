import { z } from "zod"

import type { Prisma } from "@/lib/generated/prisma/client"

import { storeTools, type SyncResult } from "../../catalogue"
import type { VaultContext } from "../../context"
import { db } from "../../db"
import { PcpError } from "../../errors"
import { newId } from "../../ids"
import { sealedLevelName } from "../../level-names"
import { hiddenCharacter } from "../../memories"
import {
  findServer,
  findServers,
  type OpenServer,
  readServerMeta,
  SERVER_META_SELECT,
  serverCreateData,
  writeServer,
  type DeviceMeta,
} from "../../server-meta"
import {
  DEVICE_URL,
  normalizeNameAndDescription,
  setServerStatus,
  slugify,
  uniqueSlug,
} from "../../servers"
import type { VoiceScope } from "../device-token"
import {
  CALL_LOG_CATALOGUE,
  CALL_LOG_TOOL,
  CAPABILITY_STATES,
  DEVICE_CATALOGUE,
  type DeviceGroup,
  type DeviceToolSpec,
  grantedTools,
} from "./catalogue"

/**
 * The owner's phone as a server in the registry (kind "device"): one per
 * phone's token, made the first time the phone announces itself and removed
 * with its token (api-tokens.ts removeDeviceServers). The phone sends states
 * only, never a name, description or schema of a tool; its tools are PCP's
 * catalogue for the groups it was granted. An ordinary server otherwise:
 * its levels start at ask, but for the log of its calls, which is made allowed
 * for all tokens as a token's own log is (log-server/server.ts), and are the
 * owner's to change.
 */

/** One line the phone says of itself: short, and only what shows on screen. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/[\n\t]/.test(value) && !hiddenCharacter(value), {
      message: "One line of visible characters.",
    })

const state = z.enum(CAPABILITY_STATES)

/** PUT /api/voice/v1/device. Fields a later app adds are ignored. */
export const ANNOUNCEMENT = z.object({
  name: line(40),
  model: line(60),
  os: line(40),
  app_version: line(40),
  locale: line(40),
  time_zone: line(60),
  catalogue: z.number().int().min(1),
  capabilities: z.object({
    time: state,
    location: state,
    calendar: state,
    reminders: state,
    // Left out by an app from before it kept one.
    logs: state.default("unavailable"),
  }),
})

export type Announcement = z.infer<typeof ANNOUNCEMENT>

export type AnnouncedDevice = {
  server: { id: string; name: string; url: string }
  catalogue: number
  tools: Array<{
    name: string
    group: DeviceGroup
    tier: DeviceToolSpec["tier"]
  }>
}

export const DEVICE_DESCRIPTION =
  "The owner's own iPhone, while it is in a voice call with PCP: the time and place where they are, the calendars and reminders on it, and the log of the call."

/** The server's page, for a link the phone shows. */
function pageOf(scope: Pick<VoiceScope, "publicUrl">, id: string): string {
  return `${scope.publicUrl.replace(/\/+$/, "")}/servers/${id}`
}

/** This phone's server, while it has one. */
export async function deviceServer(
  ctx: VaultContext,
  tokenId: string,
): Promise<OpenServer | null> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId, voiceDevice: true },
    select: { deviceServerId: true },
  })

  return token?.deviceServerId
    ? findServer(ctx, {
        id: token.deviceServerId,
        vaultId: ctx.vaultId,
        kind: "device",
      })
    : null
}

/** This phone's server as the app is told of it (hello); null before one. */
export async function deviceSummary(
  scope: Pick<VoiceScope, "ctx" | "tokenId" | "publicUrl">,
): Promise<AnnouncedDevice["server"] | null> {
  const server = await deviceServer(scope.ctx, scope.tokenId)

  return server
    ? { id: server.id, name: server.name, url: pageOf(scope, server.id) }
    : null
}

/**
 * The phone says what it is and which groups of tools it offers: makes its
 * server, or brings it up to date. Saying the same again changes nothing.
 * The server is named after the phone when it is made; a name the owner
 * gave it since stays.
 */
export async function announceDevice(
  scope: VoiceScope,
  body: Announcement,
): Promise<AnnouncedDevice> {
  const { ctx } = scope
  const device: DeviceMeta = {
    tokenId: scope.tokenId,
    model: body.model,
    os: body.os,
    appVersion: body.app_version,
    // An app older or newer than PCP: the tools both know.
    catalogue: Math.min(body.catalogue, DEVICE_CATALOGUE),
    capabilities: body.capabilities,
  }
  let server = await deviceServer(ctx, scope.tokenId)

  if (server) {
    // Before the phone counts as knowing its log, so that a failure between
    // the two leaves it to the next announcement.
    if (hasCallLog(device) && !hasCallLog(await readDevice(ctx, server.id))) {
      await allowCallLog(ctx, server.id)
    }

    await writeServer(ctx, server.id, { device })
  } else {
    server = await makeServer(scope, body.name, device)
  }

  await syncDeviceTools(ctx, server)

  return {
    server: {
      id: server.id,
      name: server.name,
      url: pageOf(scope, server.id),
    },
    catalogue: DEVICE_CATALOGUE,
    tools: grantedTools(device.capabilities).map(({ name, group, tier }) => ({
      name,
      group,
      tier,
    })),
  }
}

/** Whether the phone's app, as far as PCP knows it, has a log to read. */
function hasCallLog(device: DeviceMeta | null | undefined): boolean {
  return (device?.catalogue ?? 0) >= CALL_LOG_CATALOGUE
}

/**
 * Allows the call's log for all tokens. Only as the phone first has it: what
 * the owner chose since, no level for all tokens included, stays.
 */
async function allowCallLog(
  ctx: VaultContext,
  serverId: string,
  client: Pick<Prisma.TransactionClient, "vaultToolAccess"> = db(),
): Promise<void> {
  const { key, sealed } = sealedLevelName(
    ctx,
    "vault_tool_access",
    serverId,
    serverId,
    CALL_LOG_TOOL,
  )

  await client.vaultToolAccess.upsert({
    where: { serverId_toolName: { serverId, toolName: key } },
    create: {
      vaultId: ctx.vaultId,
      serverId,
      toolName: key,
      sealed,
      access: "allowed",
    },
    update: {},
  })
}

async function makeServer(
  { ctx, tokenId }: VoiceScope,
  phoneName: string,
  device: DeviceMeta,
): Promise<OpenServer> {
  const id = newId()
  const name = await freeName(ctx, phoneName)
  const data = serverCreateData(ctx, {
    id,
    vaultId: ctx.vaultId,
    kind: "device",
    name,
    slug: await uniqueSlug(ctx, slugify(name)),
    description: DEVICE_DESCRIPTION,
    url: DEVICE_URL,
    authType: "none",
    device,
  })

  // The token names its server in the same transaction, and only while it
  // is live and has none: a phone revoked meanwhile gets none, and of two
  // announcements at once the second finds the first one's.
  const made = await db().$transaction(async (tx) => {
    const had = await tx.apiToken.findFirst({
      where: { id: tokenId, vaultId: ctx.vaultId },
      select: { deviceServerId: true },
    })
    const there = had?.deviceServerId
      ? await tx.mcpServer.count({ where: { id: had.deviceServerId } })
      : 0

    if (there > 0) {
      return false
    }

    const claimed = await tx.apiToken.updateMany({
      where: {
        id: tokenId,
        vaultId: ctx.vaultId,
        voiceDevice: true,
        revokedAt: null,
      },
      data: { deviceServerId: id },
    })

    if (claimed.count !== 1) {
      return false
    }

    await tx.mcpServer.create({ data })

    if (hasCallLog(device)) {
      await allowCallLog(ctx, id, tx)
    }

    return true
  })
  const server = made
    ? await findServer(ctx, { id, vaultId: ctx.vaultId })
    : await deviceServer(ctx, tokenId)

  if (!server) {
    throw new PcpError("not_found", "This phone is no longer signed in.")
  }

  return server
}

/** "iPhone", or "iPhone 2" when a server has that name. */
async function freeName(ctx: VaultContext, wanted: string): Promise<string> {
  const taken = new Set(
    (await findServers(ctx, { vaultId: ctx.vaultId })).map((server) =>
      server.name.toLowerCase(),
    ),
  )
  let name = wanted

  for (let n = 2; taken.has(name.toLowerCase()); n++) {
    name = `${wanted} ${n}`
  }

  return name
}

/** The owner's own name and description for it (its server's page). */
export async function describeDevice(
  ctx: VaultContext,
  serverId: string,
  input: { name: string; description: string },
): Promise<void> {
  if (!(await readDevice(ctx, serverId))) {
    throw new PcpError("not_found", "That phone does not exist.")
  }

  await writeServer(ctx, serverId, normalizeNameAndDescription(input))
}

/** What the phone last said of itself. */
export async function readDevice(
  ctx: VaultContext,
  serverId: string,
): Promise<DeviceMeta | null> {
  const row = await db().mcpServer.findFirst({
    where: { id: serverId, vaultId: ctx.vaultId, kind: "device" },
    select: SERVER_META_SELECT,
  })

  return (row && readServerMeta(ctx, row).device) ?? null
}

/**
 * Writes the phone's tools: the catalogue's, for the groups it was granted.
 * Nothing is asked of the phone; a newer PCP's texts are written with the
 * phone's next announcement.
 */
export async function syncDeviceTools(
  ctx: VaultContext,
  server: Pick<OpenServer, "id">,
): Promise<SyncResult> {
  const device = await readDevice(ctx, server.id)
  const tools = grantedTools(device?.capabilities ?? {}).map((each) =>
    each.listed(),
  )
  const toolCount = await storeTools(ctx, server.id, tools)
  await setServerStatus(ctx, server.id, "ok", "", { lastSyncedAt: new Date() })

  return { status: "ok", message: "", toolCount }
}
