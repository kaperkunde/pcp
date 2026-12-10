-- CreateTable
CREATE TABLE "browser_persistent_profile" (
    "vault_id" TEXT NOT NULL PRIMARY KEY,
    "sites" BLOB,
    "archive" BLOB,
    "size" INTEGER NOT NULL DEFAULT 0,
    "files" INTEGER NOT NULL DEFAULT 0,
    "over_limit" BOOLEAN NOT NULL DEFAULT false,
    "saved_at" DATETIME,
    CONSTRAINT "browser_persistent_profile_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vault" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
