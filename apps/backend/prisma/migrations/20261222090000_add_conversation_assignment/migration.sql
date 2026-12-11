-- Conversations confiées à un membre de l'équipe : il reçoit les alertes de ce client à la place du propriétaire.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "whatsapp_number" TEXT;
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "assigned_user_id" TEXT;
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "assigned_at" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "conversations_assigned_user_id_idx" ON "conversations"("assigned_user_id");

DO $$ BEGIN
  ALTER TABLE "conversations" ADD CONSTRAINT "conversations_assigned_user_id_fkey" FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
