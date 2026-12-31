import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createApiToken,
  resolveApiToken,
  revokeApiToken,
  setVoiceKeys,
} from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { updateEndpoint } from "../endpoints"
import { readRequestLog } from "../request-log"
import { readSecretScopes, scopeCovers } from "../secret-scope"
import { resolveSecretRef } from "../secret-refs"
import { SETTING_USES } from "../secret-uses"
import { createSecret, readSecretValue, updateSecret } from "../secrets"
import { setSetting } from "../settings"
import { scratchDatabase } from "../test-db"
import { voiceKeyForDevice } from "../upstream"
import { setupVault } from "../vault"
import {
  addVoiceProvider,
  readVoiceHandoffs,
  readVoiceProviders,
  removeVoiceProvider,
  SETTING_VOICE,
  type VoiceProvider,
} from "./config"
import { type FakePhone, signInPhone } from "./fake-phone"
import { storeTypedKey, TYPED_KEY_BODY } from "./handoff"
import { VOICE_KEY_HANDOFFS_PER_HOUR } from "./limits"
import { voiceSetup } from "./setup"
import { speechEndpointFixture } from "./test-speech"

// The hand-off is the only place PCP gives out a secret's value: here every
// way it must not.

const KEY = "sk_voice_abcdefghijklmnop"

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let provider: VoiceProvider
let secretId: string

beforeEach(async () => {
  resetRateLimits()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: true })
  secretId = (
    await createSecret(ctx, { name: "Eleven key", value: `${KEY}\n` })
  ).id
  provider = await addVoiceProvider(
    ctx,
    { kind: "elevenlabs", addedBy: "owner" },
    async () => secretId,
  )
})

afterEach(async () => {
  resetRateLimits()
  await cleanup()
})

/** The refusal of a hand-off, which never holds the key. */
async function refused(
  id = provider.id,
  scope: { ctx: VaultContext; tokenId: string } = phone.scope,
) {
  try {
    await voiceKeyForDevice(scope, id)
  } catch (error) {
    const { code, message, stack } = error as Error & { code: string }
    expect(`${message}${stack}${JSON.stringify(error)}`).not.toContain(KEY)
    return { code, message }
  }
  throw new Error("The key was handed over.")
}

const logged = async () => readRequestLog(ctx, {})

/** Writes the setting as no page would. */
const force = (change: Partial<VoiceProvider>) =>
  setSetting(
    ctx,
    SETTING_VOICE,
    JSON.stringify({ providers: [{ ...provider, ...change }] }),
  )

describe("the hand-off", () => {
  it("gives a phone the owner shares keys with its provider's key, and logs the secret's name", async () => {
    const { version, ...handed } = await voiceKeyForDevice(
      phone.scope,
      provider.id,
    )
    expect(handed).toEqual({
      provider_id: provider.id,
      driver: "elevenlabs_ws",
      base_url: "https://api.elevenlabs.io",
      auth: { header: "xi-api-key", prefix: "" },
      key: KEY,
    })
    expect(version).toBe(
      (await voiceSetup(phone.scope, { picksVoice: true })).providers[0]!.key
        .version,
    )

    const log = await logged()
    expect(JSON.stringify(log)).toContain('"voice_key"')
    expect(JSON.stringify(log)).toContain('"Eleven key"')
    expect(JSON.stringify(log)).toContain(phone.tokenId)
    expect(JSON.stringify(log)).not.toContain(KEY)
    expect(await readVoiceHandoffs(ctx)).toEqual([
      {
        providerId: provider.id,
        tokenId: phone.tokenId,
        at: expect.any(String),
      },
    ])
  })

  it("needs the box ticked, as it is now", async () => {
    await setVoiceKeys(ctx, phone.tokenId, false)
    // The scope of a request under way still says it was.
    expect(phone.scope.shareKeys).toBe(true)
    expect(await refused()).toMatchObject({ code: "keys_not_shared" })

    const other = await signInPhone(ctx, { keys: false, name: "Second" })
    expect(await refused(provider.id, other.scope)).toMatchObject({
      code: "keys_not_shared",
    })
    expect(await readVoiceHandoffs(ctx)).toEqual([])
    expect(JSON.stringify(await logged())).not.toContain("voice_key")
  })

  it("needs the phone signed in: not revoked, expired or gone", async () => {
    await db().apiToken.update({
      where: { id: phone.tokenId },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    })
    expect(await refused()).toMatchObject({ code: "unauthorized" })
    await db().apiToken.update({
      where: { id: phone.tokenId },
      data: { expiresAt: null },
    })
    await revokeApiToken(ctx, phone.tokenId)
    expect(await refused()).toMatchObject({ code: "unauthorized" })
    await db().apiToken.delete({ where: { id: phone.tokenId } })
    expect(await refused()).toMatchObject({ code: "unauthorized" })
  })

  it("is never an assistant's, whatever its row says", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const { tokenId } = (await resolveApiToken(token))!
    expect(await refused(provider.id, { ctx, tokenId })).toMatchObject({
      code: "not_voice_device",
    })
    await db().apiToken.update({
      where: { id: tokenId },
      data: { voiceKeys: true },
    })
    expect(await refused(provider.id, { ctx, tokenId })).toMatchObject({
      code: "not_voice_device",
    })
  })

  it("knows the setting's providers only", async () => {
    expect(await refused("vp_nope")).toMatchObject({ code: "not_found" })
    // A secret's own id opens nothing.
    expect(await refused(secretId)).toMatchObject({ code: "not_found" })
    await removeVoiceProvider(ctx, provider.id)
    expect(await refused()).toMatchObject({ code: "not_found" })
  })

  it("never gives a managed secret or a one-time code's seed", async () => {
    const { id: seed } = await createSecret(ctx, {
      name: "Code",
      kind: "totp",
      value: "JBSWY3DPEHPK3PXP",
    })
    await force({ secretId: seed })
    expect((await refused()).message).toMatch(/secret is gone/)

    await force({})
    await db().secret.update({
      where: { id: secretId },
      data: { kind: "generated" },
    })
    expect((await refused()).message).toMatch(/secret is gone/)
  })

  it("has none for a voice PCP speaks with itself", async () => {
    await force({ kind: "service", serviceId: "some-service" })
    expect(await refused()).toMatchObject({ code: "forbidden" })
  })

  it("gives an endpoint's key only for the address and key the owner chose", async () => {
    const endpoint = await speechEndpointFixture(ctx, {
      key: "sk-endpoint-abcdefgh",
    })
    const chosen = await addVoiceProvider(
      ctx,
      {
        kind: "endpoint",
        endpointId: endpoint.id,
        baseUrl: "https://speech.example.com/v1",
        defaultModel: "speaker-1",
        addedBy: "owner",
      },
      async () => endpoint.secretId,
    )
    expect(await voiceKeyForDevice(phone.scope, chosen.id)).toMatchObject({
      driver: "openai_speech",
      base_url: "https://speech.example.com/v1",
      auth: { header: "Authorization", prefix: "Bearer " },
      key: "sk-endpoint-abcdefgh",
    })

    await updateEndpoint(ctx, endpoint.id, {
      name: "Speech API",
      baseUrl: "https://speech.example.com/v1",
      specSource: "upload",
      readOnly: false,
      authType: "header",
      authSecretId: secretId,
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
    })
    expect((await refused(chosen.id)).message).toMatch(/changed since/)
  })

  it("refuses a value no header can carry, without quoting it", async () => {
    await updateSecret(ctx, secretId, { value: `${KEY} with\nmore` })
    expect((await refused()).message).toMatch(/character a header/)
  })

  it("happens so many times an hour, for each phone", async () => {
    for (let n = 0; n < VOICE_KEY_HANDOFFS_PER_HOUR; n++) {
      await voiceKeyForDevice(phone.scope, provider.id)
    }
    expect(await refused()).toMatchObject({ code: "paced" })

    const other = await signInPhone(ctx, { keys: true, name: "Second" })
    expect((await voiceKeyForDevice(other.scope, provider.id)).key).toBe(KEY)
  })
})

describe("a key typed in the app", () => {
  const body = (over: object = {}) =>
    TYPED_KEY_BODY.parse({
      kind: "orq",
      name: null,
      base_url: null,
      model: null,
      default_voice: null,
      key: "orq-typed-0123456789",
      ...over,
    })

  it("becomes a new secret for the voice setting alone, and a provider of the phone's", async () => {
    const added = await storeTypedKey(phone.scope, body())
    expect(added).toMatchObject({
      kind: "orq",
      name: "Orq",
      addedBy: "phone",
      addedByToken: phone.tokenId,
    })
    const id = added.secretId!
    expect(await readSecretValue(ctx, id)).toBe("orq-typed-0123456789")

    expect((await readSecretScopes(ctx, [id])).get(id)).toMatchObject({
      anywhere: false,
      consumers: [{ id: SETTING_USES.voice.id, inUse: true, granted: false }],
    })
    expect(await scopeCovers(ctx, id, SETTING_USES.webSearch.id)).toBe(false)
    await expect(
      resolveSecretRef(ctx, "Orq voice key", {
        kind: "setting",
        consumer: SETTING_USES.webSearch,
      }),
    ).rejects.toThrow(/has not allowed/)
  })

  it("never writes over a secret PCP holds", async () => {
    const { id } = await createSecret(ctx, {
      name: "Orq voice key",
      value: "the-one-before",
    })
    const added = await storeTypedKey(phone.scope, body())
    expect(added.secretId).not.toBe(id)
    expect(await readSecretValue(ctx, id)).toBe("the-one-before")
  })

  it("leaves no secret behind when the provider exists or is refused", async () => {
    const before = await db().secret.count()
    await expect(
      storeTypedKey(phone.scope, body({ kind: "elevenlabs" })),
    ).rejects.toMatchObject({ code: "conflict" })
    for (const over of [
      { base_url: "https://api.example.com" },
      { kind: "openai_compatible" },
      { kind: "openai_compatible", base_url: "http://api.example.com" },
      { kind: "openai_compatible", base_url: "https://192.168.1.2/v1" },
      { kind: "openai_compatible", base_url: "https://a:b@api.example.com" },
    ]) {
      await expect(
        storeTypedKey(phone.scope, body(over)),
      ).rejects.toMatchObject({ code: "validation" })
    }
    expect(await db().secret.count()).toBe(before)
    expect(await readVoiceProviders(ctx)).toHaveLength(1)
  })

  it("is taken from a phone PCP shares no keys with, which gets none back", async () => {
    const other = await signInPhone(ctx, { keys: false, name: "Second" })
    const added = await storeTypedKey(other.scope, body())
    expect(await refused(added.id, other.scope)).toMatchObject({
      code: "keys_not_shared",
    })
  })
})
