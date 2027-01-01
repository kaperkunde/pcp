-- AlterTable
ALTER TABLE "api_token" ADD COLUMN "knock_key" BLOB;
ALTER TABLE "api_token" ADD COLUMN "knock_off" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "permission_request" ADD COLUMN "knocked_by" TEXT;
