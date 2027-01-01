-- CreateTable
CREATE TABLE "voice_chat" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "voice_key" TEXT NOT NULL,
    "current" BOOLEAN NOT NULL DEFAULT true,
    "sealed" BLOB NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "voice_chat_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "voice_chat_vault_id_voice_key_idx" ON "voice_chat"("vault_id", "voice_key");
