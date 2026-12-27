-- Phones the owner signed in with the voice app (lib/core/voice/). Added in
-- place: a table rebuild would drop api_token, and the drop cascades to
-- every row that points at it.
ALTER TABLE "api_token" ADD COLUMN "voice_device" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "api_token" ADD COLUMN "voice_keys" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "api_token" ADD COLUMN "device_server_id" TEXT;
