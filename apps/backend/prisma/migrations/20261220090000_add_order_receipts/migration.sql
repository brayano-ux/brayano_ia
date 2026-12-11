-- Reçu PDF envoyé au client sur WhatsApp quand la commande est payée ou livrée.
ALTER TABLE "order_settings" ADD COLUMN IF NOT EXISTS "receipts" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "receipt_sent_at" TIMESTAMP(3);
