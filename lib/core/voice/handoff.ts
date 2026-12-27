import { z } from "zod"

import { createSecretNamedAfter, deleteSecret } from "../secrets"
import { addVoiceProvider, type VoiceProvider } from "./config"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import {
  MAX_VOICE_ID_CHARS,
  MAX_VOICE_MODEL_CHARS,
  MAX_VOICE_NAME_CHARS,
  MAX_VOICE_URL_CHARS,
} from "./limits"
import { KEYED_KINDS, VOICE_KIND_INFO } from "./providers"

/**
 * A voice key typed in the app, on its way in: it becomes a secret of its
 * own. The way out, to a phone, is upstream.ts voiceKeyForDevice and
 * nothing else.
 */

export const TYPED_KEY_BODY = z.object({
  kind: z.enum(KEYED_KINDS),
  name: z.string().trim().max(MAX_VOICE_NAME_CHARS).nullish(),
  base_url: z.string().max(MAX_VOICE_URL_CHARS).nullish(),
  model: z.string().trim().max(MAX_VOICE_MODEL_CHARS).nullish(),
  default_voice: z.string().trim().max(MAX_VOICE_ID_CHARS).nullish(),
  /** Its messages never quote it: zod's name the rule only. */
  key: z
    .string()
    .trim()
    .min(8, "The key is too short.")
    .max(500, "The key is too long.")
    .regex(/^[\x21-\x7e]*$/, "The key has a character no API key has."),
})

export type TypedKeyBody = z.infer<typeof TYPED_KEY_BODY>

/**
 * Adds a provider with a key typed in the app: a new text secret, never
 * over one PCP holds, that only the voice setting may use, and the provider
 * marked as the phone's. Allowed to any phone of the owner's, whether or
 * not PCP shares keys with it: this hands nothing out. PCP sends nothing to
 * the address.
 */
export async function storeTypedKey(
  { ctx, tokenId }: Pick<VoiceScope, "ctx" | "tokenId">,
  body: TypedKeyBody,
): Promise<VoiceProvider> {
  if (body.kind === "openai_compatible" && !body.base_url) {
    throw new VoiceError("validation", "base_url: the provider's address.", {
      field: "base_url",
    })
  }

  if (body.kind !== "openai_compatible" && body.base_url) {
    throw new VoiceError(
      "validation",
      `base_url: ${VOICE_KIND_INFO[body.kind].title}'s address is PCP's to name.`,
      { field: "base_url" },
    )
  }

  return addVoiceProvider(
    ctx,
    {
      kind: body.kind,
      name: body.name ?? undefined,
      baseUrl: body.base_url ?? undefined,
      defaultModel: body.model ?? undefined,
      defaultVoice: body.default_voice ?? undefined,
      addedBy: "phone",
      addedByToken: tokenId,
    },
    async (provider) =>
      (
        await createSecretNamedAfter(ctx, {
          base: `${provider.name} voice key`,
          value: body.key,
          description: "Typed in PCP Voice, for speaking.",
        })
      ).id,
    (secretId) => deleteSecret(ctx, secretId),
  )
}
