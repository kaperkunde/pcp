"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import {
  carryReport,
  discardReport,
  editReport,
  sendReport,
  writeReport,
} from "@/lib/core/support/reports"
import { saveSupportConfig } from "@/lib/core/support/config"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

/**
 * The Support page (lib/core/support/): the owner writes a report about
 * PCP, reads what one says, and sends, carries or discards it; and where
 * reports go. Nothing leaves PCP but through sendReportAction, or by the
 * owner's own browser.
 */

export type SupportResult = ActionState<{ message?: string }>

function refresh() {
  // The bell counts reports that wait, on every page.
  revalidatePath("/", "layout")
}

export async function writeReportAction(
  _previous: SupportResult,
  formData: FormData,
): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    const report = await writeReport(ctx, {
      kind: field(formData, "kind") === "idea" ? "idea" : "problem",
      text: field(formData, "text"),
      publicUrl: await publicUrlFor(ctx),
    })
    return { id: report.id }
  })

  if (result.status !== "ok") {
    return result
  }

  redirect(`/support/${result.id}`)
}

export async function editReportAction(
  id: string,
  _previous: SupportResult,
  formData: FormData,
): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await editReport(ctx, id, {
      text: field(formData, "text"),
      publicUrl: await publicUrlFor(ctx),
    })
    return { message: "Saved. Read it once more above." }
  })

  refresh()
  return result
}

export async function sendReportAction(
  id: string,
  basis: string,
  email: string,
  remember: boolean,
): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await sendReport(ctx, id, basis, email, remember)
    return {}
  })

  refresh()
  return result
}

export async function carryReportAction(id: string): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await carryReport(ctx, id)
    return {}
  })

  refresh()
  return result
}

export async function discardReportAction(id: string): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await discardReport(ctx, id)
    return {}
  })

  refresh()
  return result
}

export async function saveSupportAction(
  _previous: SupportResult,
  formData: FormData,
): Promise<SupportResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    const config = await saveSupportConfig(ctx, {
      on: field(formData, "on") === "on",
      page: field(formData, "page"),
      directUrl: field(formData, "directUrl"),
      secretId: field(formData, "secretId") || null,
      agent: field(formData, "agent"),
      email: field(formData, "email"),
      shared: field(formData, "shared") === "on",
    })
    return {
      message: config.on ? "Saved." : "Saved. Reporting is off.",
    }
  })

  refresh()
  return result
}
