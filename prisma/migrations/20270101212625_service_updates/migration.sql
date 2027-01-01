-- CreateTable
CREATE TABLE "service_updates" (
    "server_id" TEXT NOT NULL PRIMARY KEY,
    "choice" BLOB,
    "log" BLOB,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "service_updates_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_server" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
