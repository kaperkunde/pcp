-- CreateTable
CREATE TABLE "tool_grouping" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "tool_name" TEXT NOT NULL,
    "sealed" BLOB NOT NULL,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "tool_grouping_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "tool_grouping_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "tool_group" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "grouping_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "sealed" BLOB NOT NULL,
    CONSTRAINT "tool_group_grouping_id_fkey" FOREIGN KEY ("grouping_id") REFERENCES "tool_grouping" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "api_token_tool_group_access" (
    "token_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "updated_at" DATETIME NOT NULL,

    PRIMARY KEY ("token_id", "group_id"),
    CONSTRAINT "api_token_tool_group_access_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_token" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "api_token_tool_group_access_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "tool_group" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "vault_tool_group_access" (
    "group_id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "vault_tool_group_access_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "tool_group" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "vault_tool_group_access_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "tool_grouping_vault_id_idx" ON "tool_grouping"("vault_id");

-- CreateIndex
CREATE UNIQUE INDEX "tool_grouping_server_id_tool_name_key" ON "tool_grouping"("server_id", "tool_name");

-- CreateIndex
CREATE INDEX "tool_group_grouping_id_idx" ON "tool_group"("grouping_id");

-- CreateIndex
CREATE INDEX "vault_tool_group_access_vault_id_idx" ON "vault_tool_group_access"("vault_id");
