-- CreateTable
CREATE TABLE "support_report" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "token_id" TEXT,
    "status" TEXT NOT NULL,
    "content_key" TEXT NOT NULL,
    "sealed" BLOB NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changed_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "support_report_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "support_report_vault_id_status_idx" ON "support_report"("vault_id", "status");

-- CreateIndex
CREATE INDEX "support_report_created_at_idx" ON "support_report"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "support_report_vault_id_content_key_key" ON "support_report"("vault_id", "content_key");
