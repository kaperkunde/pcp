-- AlterTable
ALTER TABLE "permission_request" ADD COLUMN "asker_ciphertext" BLOB;

-- CreateTable
CREATE TABLE "api_token_session_allowance" (
    "token_id" TEXT NOT NULL,
    "session" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "tool_name" TEXT NOT NULL,
    "sealed" BLOB NOT NULL,
    "until" DATETIME NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("token_id", "session", "server_id", "tool_name"),
    CONSTRAINT "api_token_session_allowance_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_token" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "api_token_session_allowance_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "api_token_session_allowance_until_idx" ON "api_token_session_allowance"("until");
