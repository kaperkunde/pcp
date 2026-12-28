"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import { loadResourceLimits } from "@/lib/core/resources/state"
import {
  createEndpoint,
  updateEndpoint,
  type EndpointInput,
} from "@/lib/core/endpoints"
import { invalid } from "@/lib/core/errors"
import { readPatches, type PatchOperation } from "@/lib/core/openapi/patch"
import { renameServerSlug } from "@/lib/core/servers"
import { field, file, guarded } from "@/lib/server/action-state"
import { extraHeadersFrom } from "@/lib/server/extra-headers"
import { requireContext } from "@/lib/server/session"

import type { ServerActionResult } from "./servers"

/**
 * Adding and editing API endpoints. Refreshing, enabling and removing one
 * use the server actions in ./servers: an endpoint is a server to them.
 */

/** The edits field: a JSON Patch, or empty for none. */
function patchesFrom(formData: FormData): PatchOperation[] {
  const text = field(formData, "patches").trim()

  if (!text) {
    return []
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw invalid(
      `The edits are not JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return readPatches(parsed)
}

/** How a JWT is made: a ready-made setting, or the owner's own. */
function jwtFrom(formData: FormData): unknown {
  const preset = field(formData, "jwtPreset")

  if (preset !== "custom") {
    return { preset }
  }

  const given = (name: string) => field(formData, name).trim() || undefined
  const seconds = (name: string) => {
    const text = given(name)
    return text === undefined ? undefined : Number(text)
  }
  const claims = given("jwtClaims")
  const tokenUrl = given("jwtTokenUrl")
  let parsed: unknown

  try {
    parsed = claims === undefined ? undefined : JSON.parse(claims)
  } catch (error) {
    throw invalid(
      `The further claims are not JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  // Undefined ones go: the shape is closed, and its text is what is kept.
  return JSON.parse(
    JSON.stringify({
      preset,
      algorithm: field(formData, "jwtAlgorithm"),
      audience: given("jwtAudience"),
      lifetime_s: seconds("jwtLifetime"),
      backdate_s: seconds("jwtBackdate"),
      claims: parsed,
      exchange:
        field(formData, "jwtUse") === "exchange"
          ? { token_url: tokenUrl ?? "", scope: given("jwtScope") }
          : undefined,
    }),
  )
}

/**
 * The signing fields (#228): the scheme and what it takes, as the shape
 * signing/config.ts checks; endpoints.ts checks it through.
 */
function signingFrom(formData: FormData): unknown {
  const scheme = field(formData, "signingScheme")

  if (scheme === "aws-sigv4") {
    return {
      scheme,
      region: field(formData, "signingRegion").trim(),
      service: field(formData, "signingService").trim(),
    }
  }

  if (scheme === "oauth1-hmac-sha1") {
    const realm = field(formData, "signingRealm").trim()
    return realm ? { scheme, realm } : { scheme }
  }

  if (scheme === "jwt") {
    return { scheme, jwt: jwtFrom(formData) }
  }

  const text = field(formData, "signingRecipe").trim()

  if (!text) {
    throw invalid("Enter the signing recipe.")
  }

  try {
    return { scheme: "recipe", recipe: JSON.parse(text) as unknown }
  } catch (error) {
    throw invalid(
      `The signing recipe is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function inputFrom(formData: FormData): Promise<EndpointInput> {
  const specSource =
    field(formData, "specSource") === "upload" ? "upload" : "url"
  const chosen = field(formData, "authType")
  const authType =
    chosen === "header" ||
    chosen === "basic" ||
    chosen === "oauth" ||
    chosen === "signed"
      ? chosen
      : ("none" as const)
  let specText: string | null = null

  if (specSource === "upload") {
    const upload = file(formData, "specFile")

    if (upload) {
      // Checked before reading, so an oversized file costs nothing.
      const { specBytes } = await loadResourceLimits()

      if (upload.size > specBytes) {
        throw invalid(
          `That file is larger than ${Math.round(specBytes / 1024 / 1024)} MB, the most PCP reads (Settings → Resources).`,
        )
      }

      specText = await upload.text()
    }
  }

  return {
    name: field(formData, "name"),
    description: field(formData, "description"),
    baseUrl: field(formData, "baseUrl") || null,
    specSource,
    specUrl: specSource === "url" ? field(formData, "specUrl") : null,
    specText,
    patches: patchesFrom(formData),
    readOnly: field(formData, "readOnly") === "on",
    publicOnly: field(formData, "publicOnly") === "on",
    authType,
    authHeaderName: field(formData, "authHeaderName"),
    authValueTemplate: field(formData, "authValueTemplate"),
    authSecretId: field(formData, "authSecretId") || null,
    authUsername: field(formData, "authUsername") || null,
    authExtraHeaders: extraHeadersFrom(formData),
    authSecretName: field(formData, "authSecretName") || null,
    authSecretValue: field(formData, "authSecretValue") || null,
    oauthClientId: field(formData, "oauthClientId") || null,
    oauthClientSecretId: field(formData, "oauthClientSecretId") || null,
    oauthClientSecretValue: field(formData, "oauthClientSecretValue") || null,
    oauthScope: field(formData, "oauthScope") || null,
    oauthAuthorizeParams: field(formData, "oauthAuthorizeParams") || null,
    ...(authType === "signed"
      ? {
          signing: signingFrom(formData),
          signKeyIdSecretId: field(formData, "signKeyIdSecretId") || null,
          signKeyIdSecretName: field(formData, "signKeyIdSecretName") || null,
          signKeyIdSecretValue: field(formData, "signKeyIdSecretValue") || null,
          signTokenSecretId: field(formData, "signTokenSecretId") || null,
          signTokenSecretSecretId:
            field(formData, "signTokenSecretSecretId") || null,
          jwtValues: {
            keyId: field(formData, "jwtKeyId"),
            issuer: field(formData, "jwtIssuer"),
            subject: field(formData, "jwtSubject"),
            installationId: field(formData, "jwtInstallationId"),
          },
        }
      : {}),
  }
}

export async function createEndpointAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const result = await guarded(async () =>
    createEndpoint(ctx, await inputFrom(formData)),
  )

  if (result.status !== "ok") {
    return result
  }

  // The schema was read on the way in: the page it opens on shows the
  // tools, or what was left out.
  revalidatePath("/servers")
  redirect(`/servers/${result.id}`)
}

export async function updateEndpointAction(
  _previous: ServerActionResult,
  formData: FormData,
): Promise<ServerActionResult> {
  const ctx = await requireContext()
  const id = field(formData, "id")

  const result = await guarded(async () => {
    // "Public addresses only" is the page's own switch, not the form's.
    const { sync } = await updateEndpoint(ctx, id, {
      ...(await inputFrom(formData)),
      publicOnly: undefined,
    })

    const slug = field(formData, "slug")
    if (slug) {
      await renameServerSlug(ctx, id, slug)
    }

    const tools = `${sync.toolCount} tool${sync.toolCount === 1 ? "" : "s"}`
    return {
      message: `Saved. ${tools} from the schema.${sync.message ? ` ${sync.message}` : ""}`,
    }
  })

  revalidatePath("/servers")
  revalidatePath(`/servers/${id}`)

  return result
}
