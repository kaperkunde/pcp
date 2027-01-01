-- A download link is no longer limited by how often or how much it is read,
-- only by its time: nothing reads these counts any more, for links that
-- still work either. A plain DROP COLUMN, not Prisma's table rebuild.
ALTER TABLE "file_link" DROP COLUMN "uses";
ALTER TABLE "file_link" DROP COLUMN "max_uses";
ALTER TABLE "file_link" DROP COLUMN "served_bytes";
