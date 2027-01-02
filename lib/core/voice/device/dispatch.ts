import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "../../context"
import { db } from "../../db"
import { sniffMediaType } from "../../media-types"
import type { OpenServer } from "../../server-meta"
import { argumentsResult, familyError } from "../../tools/family"
import type { ToolErrorCode } from "../../tools/outcome"
import {
  DEVICE_ASKING_TIMEOUT_MS,
  DEVICE_CALL_TIMEOUT_MS,
  MAX_DEVICE_MESSAGE_CHARS,
  MAX_DEVICE_PICTURE_BYTES,
  MAX_DEVICE_PICTURE_RESULT_BYTES,
} from "../limits"
import { callDevice, type DeviceErrorCode } from "../link"
import { deviceTool, PLACE_CATALOGUE } from "./catalogue"
import { phoneToolName } from "./names"
import { readDevice } from "./server"

/**
 * One call of a phone's tool (upstream.ts dispatchKind): checked against
 * the catalogue, sent over the stream the phone holds open, and its answer
 * checked against the tool's output before an assistant sees it. With no
 * stream nothing is sent and nothing waits: the phone is not in a call.
 */

const OFFLINE =
  "The owner's iPhone is not in a call, so its tools cannot run now. They work while the owner has a voice call open in the PCP Voice app."

const CODES: Record<
  Exclude<DeviceErrorCode, "device_offline">,
  { code: ToolErrorCode; says: string }
> = {
  permission_denied: {
    code: "forbidden",
    says: "The owner's iPhone does not allow this: access is off for the app in its Settings, or in the app itself.",
  },
  not_found: {
    code: "not_found",
    says: "The owner's iPhone did not find it. If you gave an id, list again for the ids as they are now.",
  },
  invalid: {
    code: "validation",
    says: "The owner's iPhone could not use these arguments.",
  },
  unavailable: {
    code: "upstream",
    says: "The owner's iPhone cannot do this just now. It may have to be unlocked first.",
  },
  failed: { code: "upstream", says: "It failed on the owner's iPhone." },
  timeout: {
    code: "timeout",
    says: `The owner's iPhone did not answer within ${DEVICE_CALL_TIMEOUT_MS / 1_000} seconds. A change may still have been made: look before you make it again.`,
  },
  busy: {
    code: "paced",
    says: "The owner's iPhone has too many calls waiting. Try again in a moment.",
  },
  cancelled: {
    code: "timeout",
    says: "The call ended before the owner's iPhone answered. A change may still have been made: look before you make it again.",
  },
}

/**
 * The same for a tool the phone asks the owner about: silence is mostly
 * theirs, and a no is an answer. PCP cannot tell a no from access that is off
 * by the code alone, so the phone's own words follow.
 */
const ASKING_SAYS: Partial<Record<DeviceErrorCode, string>> = {
  permission_denied:
    "The owner's iPhone does not allow this: the owner said no there, or access is off for the app. Do not ask for it again unless they want you to.",
  unavailable:
    "The owner's iPhone has nothing to hand over yet: the owner has not answered there, or it has to be unlocked first. Call again with the same arguments.",
  timeout: `The owner did not answer on their iPhone within ${DEVICE_ASKING_TIMEOUT_MS / 1_000} seconds. Nothing was shared; call again with the same arguments.`,
  cancelled:
    "The call ended before the owner answered on their iPhone. Nothing was shared.",
}

/** The picture of the phone's answer, or null when it is not a JPEG that fits. */
function pictureOf(result: unknown): Buffer | null {
  const { jpeg } = (result ?? {}) as { jpeg?: unknown }

  if (typeof jpeg !== "string") {
    return null
  }

  const bytes = Buffer.from(jpeg, "base64")

  return bytes.length <= MAX_DEVICE_PICTURE_BYTES &&
    sniffMediaType(bytes) === "image/jpeg"
    ? bytes
    : null
}

export async function callDeviceTool(
  ctx: VaultContext,
  server: Pick<OpenServer, "id" | "slug">,
  toolName: string,
  args: Record<string, unknown>,
  { signal }: { signal?: AbortSignal } = {},
): Promise<CallToolResult> {
  const label = `${server.slug}/${toolName}`
  const tool = deviceTool(toolName)
  const device = await readDevice(ctx, server.id)

  if (!tool || device?.capabilities[tool.group] !== "granted") {
    return familyError(
      `The owner's iPhone does not offer ${toolName} now.`,
      "not_found",
    )
  }

  const checked = tool.check(args, { handles: false })

  if (!checked.fits) {
    return argumentsResult(label, checked.problems)
  }

  // An older app may make the reminder without its place and say it went well.
  if (
    tool.group === "reminders" &&
    checked.args.place !== undefined &&
    device.catalogue < PLACE_CATALOGUE
  ) {
    return familyError(
      "The PCP Voice app on the owner's iPhone is too old for reminders at a place, so nothing was done. Updating the app adds them. Without place, the reminder can be made or changed now.",
      "upstream",
    )
  }

  const token = await db().apiToken.findFirst({
    where: {
      vaultId: ctx.vaultId,
      deviceServerId: server.id,
      voiceDevice: true,
      revokedAt: null,
    },
    select: { id: true },
  })
  const answer = token
    ? await callDevice(ctx.vaultId, token.id, {
        tool: phoneToolName(tool.name, device),
        arguments: checked.args,
        timeoutMs: tool.asksOnPhone
          ? DEVICE_ASKING_TIMEOUT_MS
          : DEVICE_CALL_TIMEOUT_MS,
        ...(tool.picture
          ? { maxResultBytes: MAX_DEVICE_PICTURE_RESULT_BYTES }
          : {}),
        ...(signal ? { signal } : {}),
      })
    : null

  if (!answer || (!answer.ok && answer.error.code === "device_offline")) {
    return familyError(OFFLINE, "device_offline")
  }

  if (!answer.ok) {
    const { code, says: plain } =
      CODES[answer.error.code as Exclude<DeviceErrorCode, "device_offline">]
    const says = (tool.asksOnPhone && ASKING_SAYS[answer.error.code]) || plain
    const own = phoneWords(answer.error)

    return familyError(own ? `${says} It says: ${own}` : says, code)
  }

  // Fields a later app adds are dropped here, never passed on unread.
  const result = tool.output.safeParse(answer.result)
  const picture = tool.picture ? pictureOf(answer.result) : null

  if (!result.success || (tool.picture && !picture)) {
    const where = result.success
      ? "jpeg"
      : result.error.issues
          .slice(0, 3)
          .map((issue) => issue.path.join(".") || "the answer")
          .join(", ")

    return familyError(
      `The owner's iPhone answered ${toolName} in a form PCP does not know (${where}), so the answer was left out.${tool.tier === "read" ? "" : " The change may have been made: look before you make it again."}`,
      "upstream",
    )
  }

  return {
    content: [
      { type: "text", text: JSON.stringify(result.data) },
      // A large one becomes a kept file on its way out (answers.ts).
      ...(picture
        ? [
            {
              type: "image" as const,
              data: picture.toString("base64"),
              mimeType: "image/jpeg",
            },
          ]
        : []),
    ],
    structuredContent: result.data as Record<string, unknown>,
  }
}

/** The phone's own words, for a code of the phone's: one short line. */
function phoneWords(error: { code: DeviceErrorCode; message: string }) {
  if (["timeout", "busy", "cancelled"].includes(error.code)) {
    return ""
  }

  return error.message
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, MAX_DEVICE_MESSAGE_CHARS)
}
