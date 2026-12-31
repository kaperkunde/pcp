-- AlterTable
ALTER TABLE "tool_result" ADD COLUMN "voice_call" TEXT;

-- CreateIndex
CREATE INDEX "tool_result_voice_call_idx" ON "tool_result"("voice_call");
