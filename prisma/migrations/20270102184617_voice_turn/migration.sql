-- CreateTable
CREATE TABLE "voice_turn" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "voice_key" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sealed" BLOB NOT NULL,
    CONSTRAINT "voice_turn_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "voice_turn_at_idx" ON "voice_turn"("at");

-- CreateIndex
CREATE UNIQUE INDEX "voice_turn_vault_id_voice_key_n_key" ON "voice_turn"("vault_id", "voice_key", "n");
