import type { VaultContext } from "../context"
import { createEndpoint } from "../endpoints"
import { createSecret } from "../secrets"

/**
 * For the tests: an API endpoint of the owner's with a speech operation, or
 * another one (`path`).
 */
export async function speechEndpointFixture(
  ctx: VaultContext,
  over: Partial<Parameters<typeof createEndpoint>[1]> & {
    path?: string
    key?: string
  } = {},
): Promise<{ id: string; secretId: string }> {
  const {
    path = "/audio/speech",
    key = "sk-endpoint-0123456789",
    ...rest
  } = over
  const { id: secretId } = await createSecret(ctx, {
    name: `Endpoint key ${Math.random()}`,
    value: key,
  })
  const { id } = await createEndpoint(ctx, {
    name: "Speech API",
    specSource: "upload",
    specText: JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Speech", version: "1" },
      paths: {
        [path]: {
          post: {
            operationId: "create_speech",
            parameters: [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
              name,
              in: "path",
              required: true,
              schema: { type: "string" },
            })),
            requestBody: {
              content: { "application/json": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "sound" } },
          },
        },
      },
    }),
    baseUrl: "https://speech.example.com/v1",
    readOnly: false,
    authType: "header",
    authSecretId: secretId,
    authHeaderName: "Authorization",
    authValueTemplate: "Bearer {{secret}}",
    ...rest,
  })
  return { id, secretId }
}
