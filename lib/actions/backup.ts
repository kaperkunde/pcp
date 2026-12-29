"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import { readExport, restoreExport } from "@/lib/core/backup"
import type { ExportPreview } from "@/lib/core/backup-format"
import { MAX_EXPORT_FILE_BYTES } from "@/lib/core/constants"
import { invalid, PcpError } from "@/lib/core/errors"
import { reconcileNetwork } from "@/lib/core/network/runtime"
import { requireSetupClaim, spendSetupClaim } from "@/lib/core/setup-claim"
import { reconcileUpdates } from "@/lib/core/updates/runtime"
import { isSetUp, unlockOwnerVault } from "@/lib/core/vault"
import {
  type ActionState,
  field,
  file,
  guarded,
} from "@/lib/server/action-state"
import {
  confirmOwner,
  TOO_MANY_ATTEMPTS,
  withinExportLimits,
  withinSignInLimits,
} from "@/lib/server/password-attempts"
import {
  clearSessionCookie,
  requireSession,
  signIn,
} from "@/lib/server/session"
import { claimCookie, clearClaimCookie } from "@/lib/server/setup-claim"

/**
 * Restoring an export (lib/core/backup.ts), in two steps through one
 * action: without `confirm`, the file is opened and what it holds is handed
 * back for the owner to read; with it, the same file is opened again and
 * written in place of everything here. The export download is a route
 * handler (app/api/export/route.ts): an action cannot send a file.
 */

export type RestoreResult = ActionState<{ preview: ExportPreview }>

async function uploadFrom(formData: FormData): Promise<Buffer> {
  const upload = file(formData, "file")

  if (!upload) {
    throw invalid("Choose an export file.")
  }

  // Checked before reading, so an oversized file costs nothing.
  if (upload.size > MAX_EXPORT_FILE_BYTES) {
    throw invalid(
      `That file is larger than ${MAX_EXPORT_FILE_BYTES / 1024 / 1024} MB.`,
    )
  }

  return Buffer.from(await upload.arrayBuffer())
}

/**
 * What boot does for rows it did not write. The vault's endpoints and
 * browser are caught up by its next request (lib/core/vault-upkeep.ts),
 * which holds the key their tools are sealed under.
 */
async function afterRestore(restoreHostSettings: boolean): Promise<void> {
  if (restoreHostSettings) {
    await reconcileNetwork({ ddnsNow: true, tlsNow: true })
    await reconcileUpdates()
  }

  revalidatePath("/", "layout")
}

/** The signed-in owner replaces their vault with the file's. */
export async function restoreAction(
  _previous: RestoreResult,
  formData: FormData,
): Promise<RestoreResult> {
  const session = await requireSession()
  const confirm = field(formData, "confirm") === "on"
  const restoreHostSettings = field(formData, "restoreHostSettings") === "on"
  const password = field(formData, "password")
  let restored = false

  const result = await guarded(async () => {
    if (!withinExportLimits(session.sessionId)) {
      throw new PcpError("forbidden", TOO_MANY_ATTEMPTS)
    }

    const { payload, preview } = await readExport(
      await uploadFrom(formData),
      field(formData, "exportPassword"),
      { into: "vault", ctx: session.ctx },
      { vaultPassword: field(formData, "vaultPassword") || undefined },
    )

    if (!confirm) {
      return { preview }
    }

    if (field(formData, "replace") !== "on") {
      throw invalid("Tick the box to confirm that everything here is replaced.")
    }

    await confirmOwner(session, formData)
    await restoreExport(
      payload,
      { into: "vault", ctx: session.ctx },
      { restoreHostSettings },
    )
    restored = true

    return { preview }
  })

  if (result.status !== "ok" || !restored) {
    return result
  }

  await afterRestore(restoreHostSettings)

  // The session went with the vault, and Touch ID with it. The owner's own
  // export opens with the password they just typed; another PCP's opens
  // with its own, and a restore confirmed with Touch ID asks for it.
  const ctx = password ? await unlockOwnerVault(password) : null

  if (ctx) {
    await signIn(ctx)
    redirect("/settings?restored=1")
  }

  await clearSessionCookie()
  redirect("/login?restored=1")
}

/** A PCP not set up yet takes the file's vault as its owner's. */
export async function restoreAtSetupAction(
  _previous: RestoreResult,
  formData: FormData,
): Promise<RestoreResult> {
  if (await isSetUp()) {
    redirect("/login")
  }

  if (!(await withinSignInLimits("export"))) {
    return { status: "error", error: TOO_MANY_ATTEMPTS }
  }

  const confirm = field(formData, "confirm") === "on"
  const restoreHostSettings = field(formData, "restoreHostSettings") === "on"
  let restored = false

  const result = await guarded(async () => {
    // As setup itself: a hosted PCP takes a vault only from whoever holds
    // pcp.gg's setup link (lib/core/setup-claim.ts).
    await requireSetupClaim(await claimCookie())

    const { payload, preview } = await readExport(
      await uploadFrom(formData),
      field(formData, "exportPassword"),
      { into: "fresh" },
      { vaultPassword: field(formData, "vaultPassword") || undefined },
    )

    if (!confirm) {
      return { preview }
    }

    await restoreExport(payload, { into: "fresh" }, { restoreHostSettings })
    await spendSetupClaim()
    restored = true

    return { preview }
  })

  if (result.status !== "ok" || !restored) {
    return result
  }

  await clearClaimCookie()
  await afterRestore(restoreHostSettings)
  redirect("/login?restored=1")
}
