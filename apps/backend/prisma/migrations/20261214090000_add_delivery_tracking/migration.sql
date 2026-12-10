-- Suivi de livraison : statut « en route », livreurs, messages automatiques au client.
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'SHIPPED' BEFORE 'DELIVERED';

ALTER TABLE "order_settings" ADD COLUMN IF NOT EXISTS "customer_updates" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "courier_id" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "shipped_at" TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivered_at" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "couriers" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "couriers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "couriers_organization_id_idx" ON "couriers"("organization_id");

DO $$ BEGIN
  ALTER TABLE "orders" ADD CONSTRAINT "orders_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "couriers" ADD CONSTRAINT "couriers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
