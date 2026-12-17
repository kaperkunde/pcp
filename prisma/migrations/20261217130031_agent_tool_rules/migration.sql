-- CreateTable
CREATE TABLE "agent_tool_rule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "sealed" BLOB NOT NULL,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "agent_tool_rule_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "agent_tool_rule_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "agent_tool_rule_vault_id_idx" ON "agent_tool_rule"("vault_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_tool_rule_server_id_name_key_key" ON "agent_tool_rule"("server_id", "name_key");
