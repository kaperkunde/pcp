"use server"

import { revalidatePath } from "next/cache"

import { invalid } from "@/lib/core/errors"
import { forgetAllChats } from "@/lib/core/voice/chat"
import {
  addChatGateway,
  changeChatGateway,
  readChatGateways,
  removeChatGateway,
  renewEndpointGateway,
} from "@/lib/core/voice/chat-config"
import { isKeyedChatKind } from "@/lib/core/voice/chat-kinds"
import { chatEndpoints } from "@/lib/core/voice/chat-target"
import { changeLineBars, chooseLineModel } from "@/lib/core/voice/line-config"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/**
 * Settings → Voice, the chats (lib/core/voice/chat-config.ts): the gateways
 * PCP asks for the owner's plain chats. The secret picked here is sent to
 * that gateway by PCP alone: the pick is the grant, and only this page makes
 * it.
 */

export type ChatResult = ActionState<{ message?: string }>

async function acted(work: () => Promise<string>): Promise<ChatResult> {
  const result = await guarded(async () => ({ message: await work() }))
  revalidatePath("/settings")
  revalidatePath("/settings/voice")
  return result
}

export async function addChatGatewayAction(
  _previous: ChatResult,
  formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const kind = field(formData, "kind")
    if (!isKeyedChatKind(kind)) throw invalid("Choose a gateway.")

    const { name } = await addChatGateway(ctx, {
      kind,
      name: field(formData, "name"),
      secretId: field(formData, "secretId"),
      defaultModel: field(formData, "model"),
      ...(kind === "openai_compatible"
        ? { baseUrl: field(formData, "url") }
        : {}),
    })
    return `Added ${name}.`
  })
}

/** "Use for chats" on an API endpoint, as the page showed it. */
export async function useEndpointForChatsAction(
  _previous: ChatResult,
  formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const [endpoint] = await chatEndpoints(ctx, field(formData, "endpoint"))

    if (
      !endpoint ||
      endpoint.baseUrl !== field(formData, "baseUrl") ||
      endpoint.secretId !== field(formData, "secretId")
    ) {
      throw invalid(
        "That endpoint changed since this page was opened. Read it again, then press Use for chats.",
      )
    }

    const { id, baseUrl, secretId } = endpoint
    const was = (await readChatGateways(ctx)).find(
      (one) => one.endpointId === id,
    )
    const { name } = was
      ? await renewEndpointGateway(ctx, was.id, { baseUrl, secretId })
      : await addChatGateway(ctx, {
          kind: "endpoint",
          name: endpoint.name.slice(0, 60),
          endpointId: id,
          baseUrl,
          secretId,
          defaultModel: field(formData, "model"),
        })
    return `Chats can go to ${name}.`
  })
}

export async function changeChatGatewayAction(
  _previous: ChatResult,
  formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    await changeChatGateway(ctx, field(formData, "id"), {
      name: field(formData, "name"),
      defaultModel: field(formData, "model"),
    })
    return "Saved."
  })
}

/** Who decides about a line that waits while the owner says more. */
export async function changeLinesAction(
  _previous: ChatResult,
  formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const gatewayId = field(formData, "gateway")
    await changeLineBars(
      ctx,
      {
        phoneBar: Number(field(formData, "phoneBar")) / 100,
        modelBar: Number(field(formData, "modelBar")) / 100,
      },
      "owner",
    )
    await chooseLineModel(ctx, { gatewayId, model: field(formData, "model") })
    return "Saved."
  })
}

export async function removeChatGatewayAction(
  _previous: ChatResult,
  formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    await removeChatGateway(ctx, field(formData, "id"))
    return "Removed."
  })
}

/** What a phone that is gone can no longer delete. */
export async function deleteChatsAction(
  _previous: ChatResult,
  _formData: FormData,
): Promise<ChatResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const deleted = await forgetAllChats(ctx)
    return deleted === 1 ? "Deleted 1 chat." : `Deleted ${deleted} chats.`
  })
}
