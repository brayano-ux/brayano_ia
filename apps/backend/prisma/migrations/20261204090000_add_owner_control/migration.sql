ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "out_of_stock" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "manager_numbers" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "whatsapp_number" TEXT NOT NULL,
    "label" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "manager_numbers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "manager_numbers_organization_id_whatsapp_number_key" ON "manager_numbers"("organization_id", "whatsapp_number");
CREATE INDEX IF NOT EXISTS "manager_numbers_organization_id_idx" ON "manager_numbers"("organization_id");

CREATE TABLE IF NOT EXISTS "agent_notices" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "ends_on" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agent_notices_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "agent_notices_organization_id_idx" ON "agent_notices"("organization_id");

CREATE TABLE IF NOT EXISTS "owner_control_settings" (
    "organization_id" TEXT NOT NULL,
    "self_chat_enabled" BOOLEAN NOT NULL DEFAULT false,
    "daily_report_enabled" BOOLEAN NOT NULL DEFAULT true,
    "daily_report_hour" INTEGER NOT NULL DEFAULT 20,
    "daily_report_last_day" TEXT,
    "last_report_questions" JSONB,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "owner_control_settings_pkey" PRIMARY KEY ("organization_id")
);

DO $$ BEGIN
  ALTER TABLE "manager_numbers" ADD CONSTRAINT "manager_numbers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "agent_notices" ADD CONSTRAINT "agent_notices_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "owner_control_settings" ADD CONSTRAINT "owner_control_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
