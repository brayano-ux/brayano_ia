-- Fidélité : carte « N achats = 1 offert », cadeaux utilisés, relance des clients inactifs.
-- CreateTable
CREATE TABLE IF NOT EXISTS "loyalty_settings" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "purchases_needed" INTEGER NOT NULL DEFAULT 5,
    "reward" TEXT NOT NULL DEFAULT '1 article offert',
    "winback_enabled" BOOLEAN NOT NULL DEFAULT false,
    "winback_days" INTEGER NOT NULL DEFAULT 30,
    "winback_offer" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "loyalty_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "loyalty_redemptions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "contact_jid" TEXT NOT NULL,
    "order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "customer_winbacks" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "contact_jid" TEXT NOT NULL,
    "offer" TEXT,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_winbacks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_settings_organization_id_key" ON "loyalty_settings"("organization_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "loyalty_redemptions_organization_id_contact_jid_idx" ON "loyalty_redemptions"("organization_id", "contact_jid");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_winbacks_organization_id_contact_jid_idx" ON "customer_winbacks"("organization_id", "contact_jid");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_winbacks_organization_id_sent_at_idx" ON "customer_winbacks"("organization_id", "sent_at");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "loyalty_settings" ADD CONSTRAINT "loyalty_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "loyalty_redemptions" ADD CONSTRAINT "loyalty_redemptions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_winbacks" ADD CONSTRAINT "customer_winbacks_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
