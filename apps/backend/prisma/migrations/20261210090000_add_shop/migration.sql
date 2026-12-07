-- Boutique en ligne : réglages, paniers, et référence du panier sur la commande.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "shop_ref" TEXT;

CREATE TABLE IF NOT EXISTS "shop_settings" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "delivery_info" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "shop_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "shop_carts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "view_token" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "total" INTEGER,
    "customer_name" TEXT NOT NULL,
    "delivery_address" TEXT NOT NULL,
    "notes" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "contact_jid" TEXT,
    "order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shop_carts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "shop_settings_organization_id_key" ON "shop_settings"("organization_id");
CREATE UNIQUE INDEX IF NOT EXISTS "shop_settings_slug_key" ON "shop_settings"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "shop_carts_order_id_key" ON "shop_carts"("order_id");
CREATE INDEX IF NOT EXISTS "shop_carts_organization_id_created_at_idx" ON "shop_carts"("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "shop_carts_expires_at_idx" ON "shop_carts"("expires_at");
CREATE UNIQUE INDEX IF NOT EXISTS "shop_carts_organization_id_ref_key" ON "shop_carts"("organization_id", "ref");

DO $$ BEGIN
  ALTER TABLE "shop_settings" ADD CONSTRAINT "shop_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "shop_carts" ADD CONSTRAINT "shop_carts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
