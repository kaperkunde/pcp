-- AlterTable
ALTER TABLE "permission_request" ADD COLUMN "folder_ciphertext" BLOB;

-- AlterTable
ALTER TABLE "tool_result" ADD COLUMN "origin" BLOB;

-- CreateTable
CREATE TABLE "folder_level" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "token_id" TEXT,
    "token_key" TEXT NOT NULL,
    "path_key" TEXT NOT NULL,
    "sealed" BLOB NOT NULL,
    "access" TEXT NOT NULL,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "folder_level_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "folder_level_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "folder_level_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_token" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "folder_level_vault_id_idx" ON "folder_level"("vault_id");

-- CreateIndex
CREATE UNIQUE INDEX "folder_level_server_id_token_key_path_key_key" ON "folder_level"("server_id", "token_key", "path_key");
