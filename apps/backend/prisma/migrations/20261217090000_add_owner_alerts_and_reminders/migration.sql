-- Rendez-vous : rappel du jour même, confirmation du client.
ALTER TABLE "appointment_settings" ADD COLUMN IF NOT EXISTS "same_day_reminder" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMP(3);
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "same_day_reminder_sent_at" TIMESTAMP(3);

-- Propriétaire : alertes WhatsApp et résumé du matin.
ALTER TABLE "owner_control_settings" ADD COLUMN IF NOT EXISTS "owner_alerts_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "owner_control_settings" ADD COLUMN IF NOT EXISTS "morning_digest_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "owner_control_settings" ADD COLUMN IF NOT EXISTS "morning_digest_hour" INTEGER NOT NULL DEFAULT 7;
ALTER TABLE "owner_control_settings" ADD COLUMN IF NOT EXISTS "morning_digest_last_day" TEXT;
