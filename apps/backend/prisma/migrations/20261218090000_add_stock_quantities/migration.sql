-- Stock en quantités : baisse à chaque commande, alerte « stock bas », remise en stock à l'annulation.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "stock_quantity" INTEGER;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "low_stock_alert" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "stock_taken" JSONB;
