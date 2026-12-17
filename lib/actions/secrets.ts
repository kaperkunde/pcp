"use server"

import { revalidatePath } from "next/cache"
import { after } from "next/server"

import {
  bindOrigin,
  endSecretAllowance,
  parseOrigins,
  unbindOrigin,
} from "@/lib/core/browser-secrets"
import { scrubFreedPages } from "@/lib/core/cleanup/runtime"
import {
  createSecret,
  deleteSecret,
  revealSecret,
  revealTotpCode,
  settingLikeValueWarning,
  updateSecret,
} from "@/lib/core/secrets"
import {
  grantSecretScope,
  removeFromSecretScope,
  setSecretAnywhere,
} from "@/lib/core/secret-scope"
import { servicesUsingSecret } from "@/lib/core/services/services"
import { restartServicesUsingSecret } from "@/lib/core/upstream"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

export type SecretActionResult = ActionState<{ id?: string; message?: string }>

export async function createSecretAction(
  _previous: SecretActionResult,
  formData: FormData,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const kind = field(formData, "kind") === "totp" ? "totp" : "text"
    // Checked before the secret is written, so a mistyped site saves nothing.
    const origins = parseOrigins(field(formData, "origins").split("\n"))
    const created = await createSecret(ctx, {
      name: field(formData, "name"),
      value: field(formData, "value"),
      description: field(formData, "description"),
      kind,
      loginName: field(formData, "loginName"),
      // One added here with no site may be used anywhere, as every secret
      // was before scopes (#162); the owner narrows it under Scope.
      anywhere: origins.length === 0,
    })

    for (const origin of origins) {
      await bindOrigin(ctx, created.id, origin)
    }

    // A value that reads like a setting is saved, and the owner told (#206).
    const warning = settingLikeValueWarning(field(formData, "value"), kind)

    return warning ? { ...created, message: `Saved. ${warning}` } : created
  })

  revalidatePath("/secrets")

  return result
}

/**
 * A secret typed into a picker (components/secret-picker.tsx): saved as a
 * plain value, usable only by what the owner then picks it for (the pick is
 * the scope grant, #162), and answered by its id and name for the picker to
 * select.
 */
export async function createPickedSecretAction(
  name: string,
  value: string,
): Promise<ActionState<{ id: string; name: string }>> {
  const ctx = await requireContext()

  return guarded(async () => {
    const created = await createSecret(ctx, {
      name: String(name),
      value: String(value),
    })

    return { id: created.id, name: String(name).trim() }
  })
}

export async function updateSecretAction(
  _previous: SecretActionResult,
  formData: FormData,
): Promise<SecretActionResult> {
  const ctx = await requireContext()
  const value = field(formData, "value")

  const id = field(formData, "id")

  const result = await guarded(async () => {
    const { kind } = await updateSecret(ctx, id, {
      name: field(formData, "name"),
      description: field(formData, "description"),
      ...(value ? { value } : {}),
      // The sign-in it belongs to, on the form of one of the owner's own.
      ...(formData.has("loginName")
        ? {
            loginName: field(formData, "loginName"),
            note: field(formData, "note"),
          }
        : {}),
      ...(formData.has("totpCompanionId")
        ? { totpCompanionId: field(formData, "totpCompanionId") || null }
        : {}),
    })

    if (!value) {
      return {}
    }

    // A value that reads like a setting is saved, and the owner told (#206).
    const warning =
      kind === "text" ? settingLikeValueWarning(value, "text") : null

    // A service keeps the value it was started with: each one whose
    // variables take this secret is made again with the new one, once this
    // answer is sent, while the request still holds the key.
    const services = await servicesUsingSecret(ctx, id)

    if (services.length === 0) {
      return warning ? { message: `Saved. ${warning}` } : {}
    }

    const publicUrl = await publicUrlFor(ctx)
    after(() => restartServicesUsingSecret(ctx, id, { publicUrl }))

    return {
      message: [
        `Saved. ${services.length === 1 ? "The service that uses it is" : `The ${services.length} services that use it are`} being restarted with the new value; their pages show how that went.`,
        ...(warning ? [warning] : []),
      ].join(" "),
    }
  })

  revalidatePath("/secrets")
  revalidatePath("/servers")

  return result
}

export async function deleteSecretAction(
  id: string,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await deleteSecret(ctx, id)
    // Its rows are zeroed in the file as they go; the log's older copy of
    // their pages goes once the answer is sent.
    after(() => scrubFreedPages({ rebuild: false }))
    return {}
  })

  revalidatePath("/secrets")

  return result
}

/** A TOTP secret's code of the moment, on the owner's own screen. */
export async function revealTotpCodeAction(
  id: string,
): Promise<ActionState<{ code: string; secondsLeft: number }>> {
  const ctx = await requireContext()

  return guarded(async () => {
    const { code, secondsLeft } = await revealTotpCode(ctx, id)
    return { code, secondsLeft }
  })
}

/** Adds a site where the browser may type the secret. */
export async function addSecretOriginAction(
  _previous: SecretActionResult,
  formData: FormData,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await bindOrigin(ctx, field(formData, "id"), field(formData, "origin"), {
      subdomains: formData.get("subdomains") === "on",
    })
    return {}
  })

  revalidatePath("/secrets")

  return result
}

/**
 * Takes a site away from the secret, and every token's allowance to have
 * it typed there.
 */
export async function removeSecretOriginAction(
  id: string,
  origin: string,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await unbindOrigin(ctx, String(id), String(origin))
    return {}
  })

  revalidatePath("/secrets")
  revalidatePath("/tokens", "layout")

  return result
}

/** Ends one token's allowance to have the secret typed at a site. */
export async function endSecretAllowanceAction(
  tokenId: string,
  secretId: string,
  origin: string,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await endSecretAllowance(ctx, {
      tokenId: String(tokenId),
      secretId: String(secretId),
      origin: String(origin),
    })
    return {}
  })

  revalidatePath("/secrets")
  revalidatePath(`/tokens/${tokenId}`)

  return result
}

export async function revealSecretAction(
  id: string,
): Promise<ActionState<{ value: string }>> {
  const ctx = await requireContext()

  return guarded(async () => ({ value: await revealSecret(ctx, id) }))
}

/**
 * Lets a server, endpoint, account, service or wrapper use the secret
 * (#162): your pick here is the grant.
 */
export async function addSecretScopeAction(
  _previous: SecretActionResult,
  formData: FormData,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await grantSecretScope(
      ctx,
      field(formData, "id"),
      field(formData, "serverId"),
    )
    return {}
  })

  revalidatePath("/secrets")

  return result
}

/** Takes one out of the secret's scope; refused while it uses it. */
export async function removeSecretScopeAction(
  id: string,
  serverId: string,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await removeFromSecretScope(ctx, String(id), String(serverId))
    return {}
  })

  revalidatePath("/secrets")

  return result
}

/** Lets the secret be used anywhere, or only within its scope. */
export async function setSecretAnywhereAction(
  id: string,
  anywhere: boolean,
): Promise<SecretActionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await setSecretAnywhere(ctx, String(id), anywhere === true)
    return {}
  })

  revalidatePath("/secrets")

  return result
}
