-- Exécuté à chaque démarrage, juste avant « prisma db push » (voir package.json, script start).
-- Contient seulement ce que db push refuse de faire seul sur une base qui a déjà des données : il exigerait
-- --accept-data-loss, une option qui peut effacer des données et qu'on n'utilise jamais. Chaque instruction est
-- sans effet si elle a déjà été appliquée. Si elle échoue (doublons réels), le démarrage s'arrête sans rien perdre.

-- Base neuve (aucune table encore) : rien à faire ici, db push crée tout.

-- Parrainage (migration 20261216090000_add_reviews_referrals) : index unique sur une table existante.
DO $$
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL THEN
    ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "referral_code" TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS "organizations_referral_code_key" ON "organizations"("referral_code");
  END IF;
END $$;
