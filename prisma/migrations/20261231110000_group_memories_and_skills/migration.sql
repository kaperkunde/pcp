-- Memories and skills a group of tokens keeps (lib/core/memories.ts,
-- lib/core/skills.ts). Added columns only: a table rebuild would drop the
-- skill table, and with it every row that points at a skill.
ALTER TABLE "memory" ADD COLUMN "group_id" TEXT REFERENCES "api_token" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "skill" ADD COLUMN "group_id" TEXT REFERENCES "api_token" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "memory_group_id_idx" ON "memory"("group_id");

-- CreateIndex
CREATE INDEX "skill_group_id_idx" ON "skill"("group_id");
