-- Notes vocales : réglage de l'agent et plafond quotidien par entreprise.
ALTER TABLE "ai_settings" ADD COLUMN IF NOT EXISTS "voice_gender" TEXT NOT NULL DEFAULT 'female';
ALTER TABLE "ai_settings" ADD COLUMN IF NOT EXISTS "voice_reply_mode" TEXT NOT NULL DEFAULT 'off';

CREATE TABLE IF NOT EXISTS "voice_note_usage" (
    "organization_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "voice_note_usage_pkey" PRIMARY KEY ("organization_id","day")
);

DO $$ BEGIN
  ALTER TABLE "voice_note_usage" ADD CONSTRAINT "voice_note_usage_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
