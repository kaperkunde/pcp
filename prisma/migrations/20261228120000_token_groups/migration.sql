-- Groups of tokens that share permissions (lib/core/token-groups.ts). Added in
-- place: a table rebuild would drop api_token, and the drop cascades to
-- every row that points at it.
ALTER TABLE "api_token" ADD COLUMN "is_group" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "api_token" ADD COLUMN "group_id" TEXT;
ALTER TABLE "api_token" ADD COLUMN "group_own" TEXT;
