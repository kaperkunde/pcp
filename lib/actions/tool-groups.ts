"use server"

import { revalidatePath } from "next/cache"

import { invalid } from "@/lib/core/errors"
import { saveOwnerGrouping } from "@/lib/core/tool-groups/admin"
import {
  MAX_GROUPS_PER_TOOL,
  MAX_GROUP_ARGUMENTS,
  MAX_GROUP_VALUE_CHARS,
  MAX_VALUE_GROUPS_PER_GROUPING,
  MAX_VALUES_PER_GROUP,
} from "@/lib/core/tool-groups/limits"
import { removeGrouping } from "@/lib/core/tool-groups/rows"
import { field, guarded } from "@/lib/server/action-state"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

import type { ServerActionResult } from "./servers"

/**
 * The owner's groups for a tool (#232), saved at once: what the form sends
 * is one JSON `payload`, read against bounds here and checked again by
 * `saveOwnerGrouping`, which makes each typed value a canonical id.
 */

function text(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw invalid(`${what} is missing.`)
  }

  return value
}

function list(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw invalid(`${what} must be a list of at most ${max}.`)
  }

  return value
}

function strings(value: unknown, what: string, max: number): string[] {
  return list(value, what, max).map((entry) => {
    const item = text(entry, what)

    if (item.length > MAX_GROUP_VALUE_CHARS * 5) {
      throw invalid(`${what} has a value that is too long.`)
    }

    return item
  })
}

function payloadFrom(formData: FormData) {
  let parsed: unknown

  try {
    parsed = JSON.parse(field(formData, "payload") || "{}")
  } catch {
    throw invalid("The groups were not understood.")
  }

  if (parsed === null || typeof parsed !== "object") {
    throw invalid("The groups were not understood.")
  }

  const body = parsed as Record<string, unknown>

  return {
    // One JSON Pointer, or several (#246).
    argument: Array.isArray(body.arguments)
      ? strings(body.arguments, "The arguments", MAX_GROUP_ARGUMENTS)
      : text(body.argument, "The argument"),
    canonical: text(body.canonical, "The canonical program"),
    label: text(body.label, "The label program"),
    calls: strings(body.calls ?? [], "The calls", 50),
    perValue: body.perValue === true,
    // With the groups the owner's answers made one per value, which the
    // save counts apart (rows.ts saveGrouping).
    groups: list(
      body.groups,
      "The groups",
      MAX_GROUPS_PER_TOOL + MAX_VALUE_GROUPS_PER_GROUPING,
    ).map((entry) => {
      const group = (entry ?? {}) as Record<string, unknown>

      return {
        ...(typeof group.id === "string" && group.id ? { id: group.id } : {}),
        name: text(group.name, "A group's name"),
        keep: strings(
          group.keep ?? [],
          "A group's values",
          MAX_VALUES_PER_GROUP,
        ),
        add: strings(
          group.add ?? [],
          "A group's new values",
          MAX_VALUES_PER_GROUP,
        ),
      }
    }),
  }
}

export async function saveToolGroupsAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const serverId = field(formData, "serverId")

  const result = await guarded(async () => {
    await saveOwnerGrouping(
      ctx,
      serverId,
      field(formData, "tool"),
      payloadFrom(formData),
      { ctx, publicUrl: await publicUrlFor(ctx) },
    )

    return { message: "Groups saved." }
  })

  revalidatePath(`/servers/${serverId}`)
  revalidatePath("/tokens", "layout")

  return result
}

export async function removeToolGroupsAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const serverId = field(formData, "serverId")

  const result = await guarded(async () => {
    await removeGrouping(ctx, serverId, field(formData, "tool"))

    return { message: "Groups removed." }
  })

  revalidatePath(`/servers/${serverId}`)
  revalidatePath("/tokens", "layout")

  return result
}
