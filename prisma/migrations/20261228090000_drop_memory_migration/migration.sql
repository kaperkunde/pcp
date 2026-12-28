-- The memory migration offer is gone from PCP, and its switch with it:
-- dropped in place, not by a table rebuild, which would drop api_token and
-- cascade to everything that references it.
ALTER TABLE "api_token" DROP COLUMN "memory_migration";
