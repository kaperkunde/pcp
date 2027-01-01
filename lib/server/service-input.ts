import type { VaultContext } from "@/lib/core/context"
import { invalid, isPcpError, PcpError } from "@/lib/core/errors"
import { createSecret } from "@/lib/core/secrets"
import { KeptFailedLaunch } from "@/lib/core/services/services"
import { DEFAULT_PUBLISH_ADDRESS } from "@/lib/core/services/definition"

import { field, fields } from "./action-state"

/**
 * A service's own part as the launch form sends it
 * (components/service-form.tsx): its name, the SSH server, where its ports
 * are published, the secret each variable takes, and the owner's note.
 */
export function serviceInputFrom(formData: FormData) {
  const exitName = field(formData, "exit.name")

  return {
    name: field(formData, "name"),
    hostId: field(formData, "hostId"),
    publish: publishFrom(formData),
    env: envFrom(formData),
    values: valuesFrom(formData),
    folders: foldersFrom(formData),
    // An exit's service: the exit PCP adds for it.
    ...(exitName
      ? { exit: { name: exitName, label: field(formData, "exit.label") } }
      : {}),
    note: field(formData, "note") || null,
  }
}

/**
 * The access to PCP given on a form (components/service-pcp-access.tsx):
 * what the service's own token reaches; undefined when it gets none. It
 * makes an API token, so whoever reads it confirms the owner with the same
 * form (confirmOwner). Checked in core (checkPcpAccess).
 */
export function pcpAccessFrom(
  formData: FormData,
): Record<string, unknown> | undefined {
  if (field(formData, "pcp.give") !== "on") {
    return undefined
  }

  const on = (name: string) => field(formData, name) === "on"

  return {
    url: field(formData, "pcp.url"),
    name: field(formData, "pcp.name"),
    allowAllServers: field(formData, "access") !== "selected",
    serverIds: fields(formData, "serverIds"),
    readAllowed: on("pcp.read"),
    keepMemories: on("keepMemories"),
    webFetch: on("webFetch"),
    runCode: on("runCode"),
    shareFiles: on("shareFiles"),
    manageEndpoints: on("manageEndpoints"),
    manageWrappers: on("manageWrappers"),
    builtinTools: fields(formData, "builtinTools"),
  }
}

/**
 * The folders of the SSH server given on a form
 * (components/service-folders.tsx), a row left empty skipped. Checked in
 * core (checkServiceFolders).
 */
export function foldersFrom(formData: FormData) {
  const paths = fields(formData, "folder.path")
  const access = fields(formData, "folder.access")
  const folders = fields(formData, "folder.folder")
    .map((folder, at) => ({
      folder,
      path: paths[at] ?? "",
      access: access[at] ?? "",
    }))
    .filter((entry) => entry.folder.trim() || entry.path.trim())

  return {
    folders,
    runAsLogin:
      folders.length > 0 && field(formData, "folder.runAsLogin") === "on",
  }
}

/** What was typed for the plain variables, as value.<NAME> fields. */
export function valuesFrom(formData: FormData): Record<string, string> {
  const values: Record<string, string> = {}

  for (const [key, value] of formData.entries()) {
    if (key.startsWith("value.") && typeof value === "string" && value) {
      values[key.slice(6)] = value
    }
  }

  return values
}

/**
 * The new secrets typed in on the launch form, by the variable that takes
 * each (env.<NAME> set to NEW_SECRET, with newSecret.<NAME>.name and
 * .value beside it).
 */
export function newSecretsFrom(
  formData: FormData,
): Array<{ variable: string; name: string; value: string }> {
  const made: Array<{ variable: string; name: string; value: string }> = []

  for (const [key, value] of formData.entries()) {
    if (key.startsWith("env.") && value === NEW_SECRET) {
      const variable = key.slice(4)
      const name = field(formData, `newSecret.${variable}.name`)
      const secret = formData.get(`newSecret.${variable}.value`)

      if (!name || typeof secret !== "string" || !secret) {
        throw invalid(`Give the new secret for ${variable} a name and a value.`)
      }

      made.push({ variable, name, value: secret })
    }
  }

  return made
}

/** The launch form's choice that types a new secret in (service-form.tsx). */
export const NEW_SECRET = "__new__"

/** The variables' secrets, as env.<NAME> fields: the empty ones left out. */
export function envFrom(formData: FormData): Record<string, string> {
  const env: Record<string, string> = {}

  for (const [key, value] of formData.entries()) {
    if (
      key.startsWith("env.") &&
      typeof value === "string" &&
      value &&
      value !== NEW_SECRET
    ) {
      env[key.slice(4)] = value
    }
  }

  return env
}

export function publishFrom(formData: FormData) {
  const containers = fields(formData, "port.container")
  const hosts = fields(formData, "port.host")

  return {
    // The SSH server's own loopback unless the owner chose its network.
    address: field(formData, "address") || DEFAULT_PUBLISH_ADDRESS,
    ports: containers.map((container, at) => {
      // Left empty: PCP picks a free port when it starts the container.
      if (!hosts[at]?.trim()) {
        return { container: Number(container) }
      }

      const host = Number(hosts[at])
      if (!Number.isInteger(host)) {
        throw invalid(`Choose the SSH server's port for port ${container}.`)
      }
      return { container: Number(container), host }
    }),
  }
}

/**
 * Runs a launch with the new secrets typed in on its form saved first and
 * bound to their variables. When the launch fails they are kept, and the
 * error says under which name, so nothing the owner typed is dropped
 * unseen: they choose it when they try again.
 */
export async function withNewSecrets<T>(
  ctx: VaultContext,
  formData: FormData,
  env: Record<string, string>,
  launch: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const bound = { ...env }
  const made: Array<{ variable: string; name: string }> = []

  try {
    for (const secret of newSecretsFrom(formData)) {
      const { id } = await createSecret(ctx, {
        name: secret.name,
        value: secret.value,
      })
      made.push({ variable: secret.variable, name: secret.name.trim() })
      bound[secret.variable] = id
    }

    return await launch(bound)
  } catch (error) {
    // The service PCP kept is bound to them: its page says it all.
    if (
      made.length === 0 ||
      !isPcpError(error) ||
      error instanceof KeptFailedLaunch
    ) {
      throw error
    }

    throw new PcpError(error.code, `${error.message}\n${keptSecrets(made)}`)
  }
}

/** The secrets a failed launch kept, in words. */
export function keptSecrets(
  made: Array<{ variable: string; name: string }>,
): string {
  const named = made
    .map((secret) => `"${secret.name}" (for ${secret.variable})`)
    .join(" and ")

  return made.length === 1
    ? `The secret you typed is kept in PCP as ${named}: choose it when you try again, or delete it on the Secrets page.`
    : `The secrets you typed are kept in PCP as ${named}: choose them when you try again, or delete them on the Secrets page.`
}
