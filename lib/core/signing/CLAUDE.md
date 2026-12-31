# Signed requests

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [API endpoints](../../../ARCHITECTURE.md#api-endpoints).
Related rules: [lib/core/openapi/CLAUDE.md](../openapi/CLAUDE.md).

- An endpoint with signed requests (#228, `lib/core/signing/`, "Signed requests" in the UI)
  is handed a signer instead (`upstream.ts endpointSigner`): AWS Signature
  V4 and OAuth 1.0a HMAC-SHA1 as code, or a recipe, a closed shape with no
  code or template (`signing/config.ts`, bounds in `signing/limits.ts`),
  kept on the definition (`openapi_spec.sealed_signing`) and never holding
  a secret; the key id, the secret and any token are the instance's
  secrets (use `signing`), and a recipe's token lives in memory only
  (`signing/token.ts`). A new part, scheme or field gets a vector in
  `signing/*.test.ts` and a test against `fake-signed-api.ts`. A JWT signed
  with a private key (scheme `jwt`, `signing/jwt.ts`) is made and exchanged
  by `@kaperkunde/jwt-auth` alone: what it lacks is added there, never here.
  Its settings are the definition's, whose key it is (`JwtValues`) the
  server's own and no secret, and the package's token source, which holds
  the key, is never kept past a call.
