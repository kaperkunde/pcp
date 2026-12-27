import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { NEW_SECRET } from "../constants"
import { db } from "../db"
import {
  createEndpoint,
  updateEndpoint,
  type EndpointInput,
} from "../endpoints"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { createSecret } from "../secrets"
import { secretUses } from "../secret-uses"
import { authHeaderNames, getServer, listServers } from "../servers"
import { scratchDatabase } from "../test-db"
import { callServerTool } from "../upstream"
import { setupVault } from "../vault"
import { HYXI_SIGNING } from "./examples"
import {
  checkOAuth1,
  checkSigV4,
  createFakeSignedApi,
  type FakeSignedApi,
} from "./fake-signed-api"
import { storedSigning } from "./rows"
import { forgetAllTokens } from "./token"

let cleanup: () => Promise<void>
let ctx: Awaited<ReturnType<typeof setupVault>>
let fake: FakeSignedApi
let api: TestApi

const PUBLIC = { publicUrl: "http://localhost:3000" }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  fake = createFakeSignedApi()
  api = await startTestApi((request, res) => {
    const answer = fake.handle(request)

    if (!answer) {
      res.statusCode = 404
      return res.end()
    }

    res.statusCode = answer.status
    res.setHeader("content-type", answer.type)
    res.end(answer.body)
  })
})

afterEach(async () => {
  forgetAllTokens()
  await api.close()
  await cleanup()
})

async function signedInput(
  overrides: Partial<EndpointInput> = {},
): Promise<EndpointInput> {
  const keyId = await createSecret(ctx, {
    name: "HYXi access key",
    value: fake.keys.accessKey,
  })

  return {
    name: "HYXi",
    specSource: "upload",
    specText: JSON.stringify(fake.spec(api.origin)),
    baseUrl: `${api.origin}/signed`,
    readOnly: false,
    authType: "signed",
    signing: HYXI_SIGNING,
    signKeyIdSecretId: keyId.id,
    authSecretId: NEW_SECRET,
    authSecretName: "HYXi secret key",
    authSecretValue: fake.keys.secretKey,
    ...overrides,
  }
}

describe("an endpoint with signed requests", () => {
  it("signs each call through its recipe's token step, and scrubs what it signed with", async () => {
    const { id, sync } = await createEndpoint(ctx, await signedInput())
    expect(sync.status).toBe("ok")
    const server = await getServer(ctx, id)

    // The recipe's headers are the credential's: no argument sets one.
    expect(await authHeaderNames(ctx, server)).toEqual([
      "accessKey",
      "timestamp",
      "nonce",
      "sign",
      "Authorization",
    ])

    const plants = await callServerTool(
      ctx,
      server,
      "listPlants",
      { body: { pageSize: 10 } },
      PUBLIC,
    )
    const data = await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S1" },
      PUBLIC,
    )

    expect(plants.isError).toBeFalsy()
    expect(data.structuredContent).toMatchObject({
      data: { deviceSn: "S1", power_w: 1234 },
    })
    expect(fake.seen.map((seen) => seen.outcome)).toEqual(["token", "ok", "ok"])

    // The API repeated the token and the key id: neither reaches the
    // assistant, nor does the secret.
    const text = JSON.stringify(plants)
    expect(text).not.toContain(fake.tokens[0])
    expect(text).not.toContain(fake.keys.accessKey)
    expect(text).not.toContain(fake.keys.secretKey)
    expect(text).toContain("[redacted]")
  })

  it("gets a new token when the API no longer takes the one it has, and tries once more", async () => {
    const { id } = await createEndpoint(ctx, await signedInput())
    const server = await getServer(ctx, id)
    await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S1" },
      PUBLIC,
    )
    fake.revokeTokens()

    const again = await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S2" },
      PUBLIC,
    )

    expect(again.structuredContent).toMatchObject({ data: { deviceSn: "S2" } })
    expect(fake.tokens).toHaveLength(2)
    expect(fake.seen.map((seen) => seen.outcome)).toEqual([
      "token",
      "ok",
      "A000002",
      "token",
      "ok",
    ])
  })

  it("says the machine's clock is off when the API refuses the time", async () => {
    const { id } = await createEndpoint(ctx, await signedInput())
    const server = await getServer(ctx, id)
    await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S1" },
      PUBLIC,
    )
    fake.skew.ms = 20 * 60 * 1000

    const refused = await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S1" },
      PUBLIC,
    )

    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toMatch(
      /HYXi refused the request's time \(A000006\).*NTP/,
    )
    expect((await getServer(ctx, id)).status).toBe("error")
  })

  it("refuses the token call with a wrong secret, says so, and never says the secret", async () => {
    const { id } = await createEndpoint(
      ctx,
      await signedInput({ authSecretValue: "not-the-secret-key" }),
    )
    const server = await getServer(ctx, id)

    const error = await callServerTool(
      ctx,
      server,
      "queryDeviceData",
      { deviceSn: "S1" },
      PUBLIC,
    ).catch((caught: unknown) => caught)

    expect((error as Error).message).toMatch(/refused PCP's token request/)
    expect((error as Error).message).not.toContain("not-the-secret-key")
    expect((await getServer(ctx, id)).status).toBe("refused")
  })

  it("keeps the recipe on the definition and the secrets on the instance, and names its uses", async () => {
    const { id } = await createEndpoint(ctx, await signedInput())
    const server = await getServer(ctx, id)
    const keyId = server.signKeyIdSecretId!

    // A second instance of the definition takes the recipe, with its own
    // secrets.
    const other = await createEndpoint(ctx, {
      name: "HYXi 2",
      specSource: "upload",
      readOnly: true,
      authType: "signed",
      baseUrl: `${api.origin}/signed`,
      definitionId: server.definitionId,
      signKeyIdSecretId: keyId,
      authSecretId: server.authSecretId,
    })

    expect(await storedSigning(ctx, other.id)).toEqual(HYXI_SIGNING)

    const uses = await secretUses(ctx, [keyId, server.authSecretId!])
    // Both instances, each by its own column.
    expect(uses.get(keyId)!.uses.map((use) => use.via)).toEqual([
      "signing",
      "signing",
    ])
    expect(uses.get(server.authSecretId!)!.uses.map((use) => use.via)).toEqual([
      "auth",
      "auth",
    ])

    // The row holds the recipe sealed, never as text.
    const row = await db().openApiSpec.findUnique({
      where: { serverId: id },
      select: { sealedSigning: true },
    })
    expect(Buffer.from(row!.sealedSigning!).toString("latin1")).not.toContain(
      "hmac-sha512",
    )
  })

  it("changes the recipe from the owner's form for every instance, and drops the other secrets once it no longer signs", async () => {
    const created = await signedInput()
    const { id } = await createEndpoint(ctx, created)
    const server = await getServer(ctx, id)
    const changed = {
      ...HYXI_SIGNING,
      recipe: { ...HYXI_SIGNING.recipe, timestamp: "s" as const },
    }

    await updateEndpoint(ctx, id, {
      ...created,
      specText: null,
      signing: changed,
      authSecretId: server.authSecretId,
    })
    expect(await storedSigning(ctx, id)).toEqual(changed)

    await updateEndpoint(ctx, id, {
      ...created,
      specText: null,
      authType: "none",
    })
    const after = await getServer(ctx, id)
    expect(after.authType).toBe("none")
    expect(after.signKeyIdSecretId).toBeNull()
    // The definition keeps how it signs, for an instance that does.
    expect(await storedSigning(ctx, id)).not.toBeNull()
    expect((await listServers(ctx)).length).toBe(1)
  })

  it("refuses a recipe outside its vocabulary before anything is made", async () => {
    await expect(
      createEndpoint(
        ctx,
        await signedInput({
          signing: { scheme: "recipe", recipe: { run: "process.env" } },
        }),
      ),
    ).rejects.toThrow(/signing configuration/)
    expect(await listServers(ctx)).toHaveLength(0)
  })

  it("signs with AWS Signature V4 and a session token", async () => {
    const echo = await startTestApi()
    const key = await createSecret(ctx, {
      name: "AWS key id",
      value: "AKIDEXAMPLE",
    })
    const session = await createSecret(ctx, {
      name: "AWS session",
      value: "session-token-value",
    })

    try {
      const { id } = await createEndpoint(ctx, {
        ...(await signedInput()),
        name: "Lambda",
        baseUrl: `${echo.origin}/signed`,
        signing: {
          scheme: "aws-sigv4",
          region: "eu-west-1",
          service: "execute-api",
        },
        signKeyIdSecretId: key.id,
        signTokenSecretId: session.id,
        authSecretName: "AWS secret",
        authSecretValue: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      })
      await callServerTool(
        ctx,
        await getServer(ctx, id),
        "queryDeviceData",
        { deviceSn: "S1" },
        PUBLIC,
      )

      const sent = echo.requests[0]!.headers
      expect(sent.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/execute-api\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
      )
      expect(sent["x-amz-security-token"]).toBe("session-token-value")
    } finally {
      await echo.close()
    }
  })

  for (const signing of [
    { scheme: "aws-sigv4", region: "eu-west-1", service: "s3" },
    { scheme: "aws-sigv4", region: "eu-west-1", service: "execute-api" },
    { scheme: "oauth1-hmac-sha1" },
  ]) {
    it(`signs what it sends, as the API checks it: ${signing.scheme} ${signing.service ?? ""}`, async () => {
      const aws = signing.scheme === "aws-sigv4"
      const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"
      const echo = await startTestApi()
      const key = await createSecret(ctx, {
        name: "Key id",
        value: "AKIDEXAMPLE",
      })
      const argument = (name: string, place: string) => ({
        name,
        in: place,
        required: place === "path",
        schema: { type: "string" },
      })

      try {
        const { id } = await createEndpoint(ctx, {
          ...(await signedInput()),
          name: "Objects",
          baseUrl: `${echo.origin}/signed`,
          specText: JSON.stringify({
            openapi: "3.0.3",
            info: { title: "Objects", version: "1" },
            servers: [{ url: `${echo.origin}/signed` }],
            paths: {
              "/{key}": {
                get: {
                  operationId: "listObjects",
                  parameters: [
                    argument("key", "path"),
                    argument("prefix", "query"),
                    argument("x-amz-meta-note", "header"),
                  ],
                  responses: { "200": { description: "Objects" } },
                },
              },
            },
          }),
          signing,
          signKeyIdSecretId: key.id,
          authSecretName: "Signing secret",
          authSecretValue: secret,
        })
        const server = await getServer(ctx, id)
        const check = (
          request: (typeof echo.requests)[number],
          with_: string,
        ) =>
          aws
            ? checkSigV4(request, {
                accessKeyId: "AKIDEXAMPLE",
                secretAccessKey: with_,
              })
            : checkOAuth1(request, echo.origin, {
                consumerKey: "AKIDEXAMPLE",
                consumerSecret: with_,
              })

        for (const prefix of ["my photos/", "a+b", "Zoë & 東京 100%~*'()"]) {
          await callServerTool(
            ctx,
            server,
            "listObjects",
            { key: "my file+1", prefix, "x-amz-meta-note": "two  words" },
            PUBLIC,
          )
          const sent = echo.requests.at(-1)!

          expect(sent.headers["x-amz-meta-note"]).toBe("two  words")
          // Percent-escapes alone, as AWS reads it: a "+" would be a plus.
          expect(decodeURIComponent(sent.url.split("?prefix=")[1]!)).toBe(
            prefix,
          )
          expect(check(sent, secret), prefix).toBe("ok")
          expect(check(sent, "another secret"), prefix).not.toBe("ok")
        }
      } finally {
        await echo.close()
      }
    })
  }
})
