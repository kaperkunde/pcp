-- CreateTable
CREATE TABLE "service_publication" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "server_id" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "secret" BLOB NOT NULL,
    "target" BLOB,
    "basis" TEXT NOT NULL DEFAULT '',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "service_publication_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "service_publication_server_id_key" ON "service_publication"("server_id");

-- CreateIndex
CREATE UNIQUE INDEX "service_publication_secret_hash_key" ON "service_publication"("secret_hash");
