"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import { invalid, PcpError } from "@/lib/core/errors"
import { KeptFailedLaunch } from "@/lib/core/services/services"
import { renameServerSlug } from "@/lib/core/servers"
import { saveServiceSettings } from "@/lib/core/services/services"
import type { ServiceStatus } from "@/lib/core/services/services"
import type { NewerImage } from "@/lib/core/services/updates"
import {
  autoUpdateService,
  checkServiceImage,
  giveServiceAccess,
  launchService,
  pauseAutoUpdates,
  publishService,
  readServiceLogs,
  relaunchService,
  readServiceStatus,
  recreateService,
  removeService,
  runHeldImage,
  runServiceAction,
  setServiceFolders,
  setServiceMcpAuth,
  setAutoUpdates,
  takeServiceAccess,
  unpublishService,
  updateService,
} from "@/lib/core/upstream"
import {
  type ActionState,
  field,
  fields,
  guarded,
} from "@/lib/server/action-state"
import { confirmOwner } from "@/lib/server/password-attempts"
import { publicUrlFor } from "@/lib/server/public-url"
import {
  envFrom,
  pcpAccessFrom,
  publishFrom,
  foldersFrom,
  serviceInputFrom,
  valuesFrom,
  withNewSecrets,
} from "@/lib/server/service-input"
import { requireContext, requireSession } from "@/lib/server/session"

import type { ServerActionResult } from "./servers"

/**
 * Services: launching one on an SSH server, reading how it is, running it
 * and removing it. Each reads the session, and lib/core/upstream.ts does the
 * work with the SSH server's key and the secrets, inside this request.
 */

export type ServiceStatusResult = ActionState<{ service: ServiceStatus }>
export type ServiceLogsResult = ActionState<{
  text: string
  truncated: boolean
}>

function revalidate(id: string) {
  revalidatePath("/servers")
  revalidatePath(`/servers/${id}`)
  revalidatePath("/tokens/[id]", "page")
}

export async function launchServiceAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const session = await requireSession()
  const { ctx } = session
  const publicUrl = await publicUrlFor(ctx)
  // A launch that failed and PCP kept: the page of the service it kept.
  let kept: string | null = null
  const result = await guarded(async () => {
    const input = serviceInputFrom(formData)
    const pcpAccess = pcpAccessFrom(formData)

    if (pcpAccess) {
      // It gets an API token: the session alone is not enough to make one.
      await confirmOwner(session, formData)
    }

    try {
      const launched = await withNewSecrets(ctx, formData, input.env, (env) =>
        launchService(
          ctx,
          {
            ...input,
            env,
            ...(pcpAccess ? { pcpAccess } : {}),
            description: field(formData, "description"),
            // Another instance of a service takes its definition from there.
            ...(field(formData, "definitionId")
              ? { definitionId: field(formData, "definitionId") }
              : { definition: field(formData, "definition") }),
          },
          { publicUrl },
        ),
      )

      return { id: launched.id, message: launched.message }
    } catch (error) {
      if (error instanceof KeptFailedLaunch) {
        kept = error.serviceId
      }

      throw error
    }
  })

  if (kept) {
    revalidatePath("/servers")
    redirect(`/servers/${kept}`)
  }

  if (result.status !== "ok" || !result.id) {
    // A secret typed in for a launch that failed is kept: listed to choose.
    revalidatePath("/servers/services/new")
    return result
  }

  revalidatePath("/servers")
  redirect(`/servers/${result.id}`)
}

/**
 * The owner's change to a service whose launch failed (its host ports,
 * plain values and secrets), and with "Launch again" its launch.
 */
export async function relaunchServiceAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => {
    const containers = fields(formData, "port.container")
    const launched = await relaunchService(
      ctx,
      id,
      {
        ...(containers.length > 0
          ? { ports: publishFrom(formData).ports }
          : {}),
        env: envFrom(formData),
        ...(field(formData, "values") ? { values: valuesFrom(formData) } : {}),
      },
      { publicUrl, launch: field(formData, "launch") === "1" },
    )

    return { message: launched ? launched.message : "Saved." }
  })

  revalidate(id)
  return result
}

/**
 * Gives a service access to PCP, or a new token in place of the one it has
 * (services/pcp-access.ts): an API token, so the owner is confirmed.
 */
export async function giveServiceAccessAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const session = await requireSession()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(session.ctx)

  const result = await guarded(async () => {
    await confirmOwner(session, formData)
    const { message } = await giveServiceAccess(
      session.ctx,
      id,
      {
        choice: pcpAccessFrom(formData),
        variables: {
          address: field(formData, "pcp.addressVariable"),
          token: field(formData, "pcp.tokenVariable"),
        },
      },
      { publicUrl },
    )

    return { message }
  })

  revalidate(id)
  revalidatePath("/tokens")
  return result
}

/** Takes a service's access to PCP away: its token is revoked at once. */
export async function takeServiceAccessAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => ({
    message: await takeServiceAccess(ctx, id, { publicUrl }),
  }))

  revalidate(id)
  revalidatePath("/tokens")
  return result
}

/**
 * The owner's switch for a service's public address
 * (services/publication.ts): on only once they ticked what it opens.
 */
export async function setServicePublicAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => {
    if (field(formData, "public") !== "on") {
      return { message: await unpublishService(ctx, id) }
    }

    if (field(formData, "understood") !== "on") {
      throw invalid("Tick that you know who can use it then.")
    }

    await publishService(ctx, id, { publicUrl })
    return { message: "It is public now, at the address above." }
  })

  revalidate(id)
  return result
}

/** The folders of its SSH server a service is given (services/folders.ts). */
export async function setServiceFoldersAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => ({
    message: await setServiceFolders(ctx, id, foldersFrom(formData), {
      publicUrl,
    }),
  }))

  revalidate(id)
  return result
}

/** The secret header its MCP server is called with (services/register-auth.ts). */
export async function setServiceMcpAuthAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => ({
    message: await setServiceMcpAuth(
      ctx,
      id,
      {
        env: field(formData, "env"),
        header: field(formData, "header"),
        template: field(formData, "template"),
        secretId: field(formData, "secret") || undefined,
      },
      { publicUrl },
    ),
  }))

  revalidate(id)
  return result
}

export async function saveServiceSettingsAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")

  const result = await guarded(async () => {
    const { envChanged } = await saveServiceSettings(ctx, id, {
      name: field(formData, "name"),
      description: field(formData, "description"),
      env: envFrom(formData),
      // Only a service with plain variables sends them.
      ...(field(formData, "values") ? { values: valuesFrom(formData) } : {}),
    })

    const slug = field(formData, "slug")
    if (slug) {
      await renameServerSlug(ctx, id, slug)
    }

    if (!envChanged) {
      return { message: "Saved." }
    }

    // The container keeps the values it was made with.
    const status = await recreateService(ctx, id, {
      publicUrl: await publicUrlFor(ctx),
    })
    return {
      message: withNote(
        "Saved, and the service was restarted with them.",
        status,
      ),
    }
  })

  revalidate(id)
  return result
}

export async function serviceStatusAction(
  id: string,
): Promise<ServiceStatusResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => ({
    service: await readServiceStatus(ctx, id, {
      publicUrl: await publicUrlFor(ctx),
    }),
  }))

  revalidate(id)
  return result
}

export async function serviceLogsAction(
  id: string,
  lines: number,
): Promise<ServiceLogsResult> {
  const ctx = await requireContext()

  return guarded(async () =>
    readServiceLogs(ctx, id, Math.min(Math.max(1, Math.trunc(lines)), 500), {
      publicUrl: await publicUrlFor(ctx),
    }),
  )
}

/** A remake's message, with what went wrong beside it (ServiceStatus.note). */
function withNote(message: string, status: { note?: string }): string {
  return status.note ? `${message} ${status.note}` : message
}

const DONE: Record<"start" | "stop" | "restart", string> = {
  start: "Started.",
  stop: "Stopped.",
  restart: "Restarted.",
}

export async function runServiceActionAction(
  id: string,
  action: "start" | "stop" | "restart",
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    if (!(action in DONE)) {
      throw invalid("Start, stop or restart.")
    }

    const status = await runServiceAction(ctx, id, action, {
      publicUrl: await publicUrlFor(ctx),
    })
    return { message: withNote(DONE[action], status) }
  })

  revalidate(id)
  return result
}

/**
 * The owner's update: the newest image of its source (or, for a service
 * built from a repository, the commit given, built on its SSH server), and
 * its container made again.
 */
export async function updateServiceAction(
  id: string,
  commit?: string,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    const { image, changed, status } = await updateService(
      ctx,
      id,
      { publicUrl: await publicUrlFor(ctx) },
      typeof commit === "string" && commit.trim()
        ? { commit: commit.trim() }
        : {},
    )
    return {
      message: withNote(
        changed
          ? `Updated to ${image}.`
          : "It already runs that image; PCP made its container again from it.",
        status,
      ),
    }
  })

  revalidate(id)
  return result
}

export type ServiceImageResult = ActionState<{ image: NewerImage }>

/**
 * The owner's look for a newer image: its source's newest digest, read on
 * its SSH server; nothing is made again.
 */
export async function checkServiceImageAction(
  id: string,
): Promise<ServiceImageResult> {
  const ctx = await requireContext()

  return guarded(async () => ({
    image: await checkServiceImage(ctx, id, {
      publicUrl: await publicUrlFor(ctx),
    }),
  }))
}

/**
 * The owner's choice of which new images PCP deploys to a service by itself
 * (services/auto-updates.ts), once they ticked who decides them then.
 */
export async function setAutoUpdatesAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")

  const result = await guarded(async () => {
    if (field(formData, "understood") !== "on") {
      throw invalid("Tick that you know who decides what runs then.")
    }

    await setAutoUpdates(ctx, id, {
      image: field(formData, "image"),
      repository: field(formData, "repository"),
      workflow: field(formData, "workflow"),
      ref: field(formData, "ref"),
    })
    return {
      message:
        "On. PCP looks for a new image when you or an assistant next use it, at most every 15 minutes.",
    }
  })

  revalidate(id)
  return result
}

/** Pauses them, goes on with them, or turns them off. */
export async function changeAutoUpdatesAction(
  id: string,
  change: "pause" | "resume" | "off",
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    if (change === "off") {
      await setAutoUpdates(ctx, id, null)
      return { message: "Turned off: every update asks you again." }
    }

    await pauseAutoUpdates(ctx, id, change === "pause")
    return { message: change === "pause" ? "Paused." : "On again." }
  })

  revalidate(id)
  return result
}

/** The owner's look now, which deploys what their choice covers. */
export async function lookForUpdateAction(
  id: string,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    const found = await autoUpdateService(ctx, id, {
      publicUrl: await publicUrlFor(ctx),
    })

    if (found.did === "failed") {
      throw new PcpError("upstream", found.message)
    }

    return {
      message: {
        nothing: "Nothing new to deploy.",
        updated: "Updated to the new image.",
        held: "There is a new image, which PCP did not deploy: its reason is on this page.",
      }[found.did],
    }
  })

  revalidate(id)
  return result
}

/** The owner runs the image PCP held for them. */
export async function runHeldImageAction(
  id: string,
  image: string,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    const { status } = await runHeldImage(ctx, id, image, {
      publicUrl: await publicUrlFor(ctx),
    })
    return { message: withNote(`Updated to ${image}.`, status) }
  })

  revalidate(id)
  return result
}

export async function removeServiceAction(
  id: string,
  choices: { volumes: boolean; registered: boolean },
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => ({
    message: await removeService(
      ctx,
      id,
      {
        volumes: choices.volumes === true,
        registered: choices.registered === true,
      },
      { publicUrl: await publicUrlFor(ctx) },
    ),
  }))

  if (result.status !== "ok") {
    return result
  }

  revalidatePath("/servers")
  redirect("/servers")
}
