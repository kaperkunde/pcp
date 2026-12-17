-- CreateTable
CREATE TABLE "permission_review" (
    "request_id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "sealed" BLOB,
    "started_at" DATETIME NOT NULL,
    "finished_at" DATETIME,
    CONSTRAINT "permission_review_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "permission_request" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "permission_review_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "permission_review_vault_id_status_idx" ON "permission_review"("vault_id", "status");
