-- Rendez-vous : rappel automatique au client la veille.
ALTER TABLE "appointment_settings" ADD COLUMN IF NOT EXISTS "reminders_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "reminder_sent_at" TIMESTAMP(3);
