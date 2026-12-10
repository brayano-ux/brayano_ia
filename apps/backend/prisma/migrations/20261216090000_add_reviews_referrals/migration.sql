-- Avis clients après livraison, et parrainage entre commerçants (un mois offert au parrain).
-- AlterTable
ALTER TABLE "order_settings" ADD COLUMN IF NOT EXISTS "review_requests" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "review_requested_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "signup_verifications" ADD COLUMN IF NOT EXISTS "referral_code" TEXT;

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "referral_code" TEXT;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "referral_credit_days" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "referral_rewarded_at" TIMESTAMP(3);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "referred_by_id" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "reviews" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "contact_jid" TEXT,
    "customer_name" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "reviews_order_id_key" ON "reviews"("order_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "reviews_organization_id_created_at_idx" ON "reviews"("organization_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "organizations_referral_code_key" ON "organizations"("referral_code");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "organizations" ADD CONSTRAINT "organizations_referred_by_id_fkey" FOREIGN KEY ("referred_by_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "reviews" ADD CONSTRAINT "reviews_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "reviews" ADD CONSTRAINT "reviews_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
