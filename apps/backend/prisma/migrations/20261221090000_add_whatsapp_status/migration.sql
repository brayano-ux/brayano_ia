-- Statut WhatsApp automatique : réglages et publications (nouveautés, codes promo, publications à la demande).
DO $$ BEGIN
  CREATE TYPE "StatusPostState" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "status_settings" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "new_products" BOOLEAN NOT NULL DEFAULT true,
    "promos" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "status_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "status_settings_organization_id_key" ON "status_settings"("organization_id");

DO $$ BEGIN
  ALTER TABLE "status_settings" ADD CONSTRAINT "status_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "status_posts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "product_id" TEXT,
    "promo_code_id" TEXT,
    "text" TEXT NOT NULL,
    "image_url" TEXT,
    "message_id" TEXT,
    "state" "StatusPostState" NOT NULL DEFAULT 'PENDING',
    "scheduled_at" TIMESTAMP(3) NOT NULL,
    "sent_at" TIMESTAMP(3),
    "audience" INTEGER,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "status_posts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "status_posts_state_scheduled_at_idx" ON "status_posts"("state", "scheduled_at");
CREATE INDEX IF NOT EXISTS "status_posts_organization_id_created_at_idx" ON "status_posts"("organization_id", "created_at");
ALTER TABLE "status_posts" ADD COLUMN IF NOT EXISTS "message_id" TEXT;
CREATE INDEX IF NOT EXISTS "status_posts_message_id_idx" ON "status_posts"("message_id");

DO $$ BEGIN
  ALTER TABLE "status_posts" ADD CONSTRAINT "status_posts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
