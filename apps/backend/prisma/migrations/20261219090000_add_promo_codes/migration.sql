-- Codes promo : boutique en ligne et conversation avec l'agent.
CREATE TABLE IF NOT EXISTS "promo_codes" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "percent_off" INTEGER,
    "amount_off" INTEGER,
    "min_total" INTEGER,
    "ends_on" TEXT,
    "max_uses" INTEGER,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "once_per_customer" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "promo_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "promo_codes_organization_id_code_key" ON "promo_codes"("organization_id", "code");

DO $$ BEGIN
  ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "promo_code" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "discount" INTEGER;
ALTER TABLE "shop_carts" ADD COLUMN IF NOT EXISTS "promo_code" TEXT;
ALTER TABLE "shop_carts" ADD COLUMN IF NOT EXISTS "discount" INTEGER;
