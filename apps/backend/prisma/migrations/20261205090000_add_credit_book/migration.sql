-- Cahier de crédit : clients qui doivent, lignes du cahier, rappels envoyés, réglages.
-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "CreditEntryKind" AS ENUM ('DEBT', 'PAYMENT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "CreditEntrySource" AS ENUM ('DASHBOARD', 'WHATSAPP');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "credit_customers" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "contact_id" TEXT,
    "language" TEXT NOT NULL DEFAULT 'fr',
    "balance" INTEGER NOT NULL DEFAULT 0,
    "owing_since" TIMESTAMP(3),
    "due_on" TEXT,
    "reminders_paused" BOOLEAN NOT NULL DEFAULT false,
    "reminder_count" INTEGER NOT NULL DEFAULT 0,
    "last_reminder_at" TIMESTAMP(3),
    "max_reached_at" TIMESTAMP(3),
    "payment_claimed_at" TIMESTAMP(3),
    "last_payment_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "credit_entries" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "kind" "CreditEntryKind" NOT NULL,
    "amount" INTEGER NOT NULL,
    "label" TEXT,
    "due_on" TEXT,
    "occurred_on" TEXT NOT NULL,
    "voided_at" TIMESTAMP(3),
    "created_by_user_id" TEXT,
    "created_by_name" TEXT,
    "created_by_number" TEXT,
    "source" "CreditEntrySource" NOT NULL DEFAULT 'DASHBOARD',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "credit_reminders" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "manual" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "credit_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "credit_settings" (
    "organization_id" TEXT NOT NULL,
    "reminders_enabled" BOOLEAN NOT NULL DEFAULT false,
    "first_reminder_after_days" INTEGER NOT NULL DEFAULT 7,
    "repeat_every_days" INTEGER NOT NULL DEFAULT 7,
    "max_reminders" INTEGER NOT NULL DEFAULT 3,
    "skip_sundays" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_settings_pkey" PRIMARY KEY ("organization_id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_customers_organization_id_balance_idx" ON "credit_customers"("organization_id", "balance");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_customers_contact_id_idx" ON "credit_customers"("contact_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "credit_customers_organization_id_phone_key" ON "credit_customers"("organization_id", "phone");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_entries_customer_id_created_at_idx" ON "credit_entries"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_entries_organization_id_created_at_idx" ON "credit_entries"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_reminders_organization_id_sent_at_idx" ON "credit_reminders"("organization_id", "sent_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credit_reminders_customer_id_idx" ON "credit_reminders"("customer_id");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_customers" ADD CONSTRAINT "credit_customers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_customers" ADD CONSTRAINT "credit_customers_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "credit_customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_reminders" ADD CONSTRAINT "credit_reminders_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_reminders" ADD CONSTRAINT "credit_reminders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "credit_customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "credit_settings" ADD CONSTRAINT "credit_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

