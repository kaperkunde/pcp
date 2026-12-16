-- Signed requests for API endpoints (#228). Columns are added in place:
-- a table rebuild of mcp_server would drop it, and the drop would cascade to
-- every row that points at it.
ALTER TABLE "mcp_server" ADD COLUMN "sign_key_id_secret_id" TEXT REFERENCES "secret" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "mcp_server" ADD COLUMN "sign_token_secret_id" TEXT REFERENCES "secret" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "mcp_server" ADD COLUMN "sign_token_secret_secret_id" TEXT REFERENCES "secret" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "openapi_spec" ADD COLUMN "sealed_signing" BLOB;
