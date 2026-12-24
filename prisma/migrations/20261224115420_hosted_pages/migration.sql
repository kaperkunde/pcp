-- CreateTable
CREATE TABLE "hosted_page" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vault_id" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "manifest" BLOB NOT NULL,
    "about" BLOB NOT NULL,
    "bytes" INTEGER NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" DATETIME,
    CONSTRAINT "hosted_page_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "hosted_page_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_token" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "hosted_page_secret_hash_key" ON "hosted_page"("secret_hash");

-- CreateIndex
CREATE INDEX "hosted_page_vault_id_idx" ON "hosted_page"("vault_id");

-- CreateIndex
CREATE INDEX "hosted_page_expires_at_idx" ON "hosted_page"("expires_at");
