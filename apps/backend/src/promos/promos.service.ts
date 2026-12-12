import { prisma } from "../database/client.js";
import { formatDay, isValidDay, localToday } from "../owner-control/notices.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { evaluatePromo, normalizePromoCode, PROMO_LIMITS, promoLabel, promoStatus, type PromoCheck } from "./promo-logic.js";
import { queuePromoStatus } from "../status/status.service.js";

/**
 * Codes promo de l'entreprise : création (tableau de bord ou WhatsApp), vérification au moment de la commande
 * (boutique et agent) et décompte des utilisations. Une commande annulée rend son utilisation.
 */

export const MAX_PROMO_CODES = 50;

export interface PromoInput {
  code: string;
  percentOff?: number | null | undefined;
  amountOff?: number | null | undefined;
  minTotal?: number | null | undefined;
  endsOn?: string | null | undefined;
  maxUses?: number | null | undefined;
  oncePerCustomer?: boolean | undefined;
}

function isUniqueViolation(error: unknown) {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "P2002");
}

export async function listPromoCodes(organizationId: string, now = new Date()) {
  const [today, rows] = await Promise.all([
    localToday(organizationId, now),
    prisma.promoCode.findMany({ where: { organizationId }, orderBy: { createdAt: "desc" } }),
  ]);
  return rows.map((row) => ({ ...row, label: promoLabel(row), status: promoStatus(row, today) }));
}

/** Codes utilisables aujourd'hui (pour savoir si la boutique affiche le champ « Code promo »). */
export async function countActivePromoCodes(organizationId: string, now = new Date()) {
  const today = await localToday(organizationId, now);
  const rows = await prisma.promoCode.findMany({ where: { organizationId, active: true }, select: { code: true, percentOff: true, amountOff: true, minTotal: true, endsOn: true, maxUses: true, usedCount: true, oncePerCustomer: true, active: true } });
  return rows.filter((row) => promoStatus(row, today) === "active").length;
}

export async function createPromoCode(organizationId: string, input: PromoInput, now = new Date()) {
  const code = normalizePromoCode(input.code);
  if (!code) throw new ValidationError("Le code doit faire 3 à 20 caractères : lettres, chiffres, - ou _ (ex. NOEL10).");
  const percentOff = input.percentOff ?? null;
  const amountOff = input.amountOff ?? null;
  if ((percentOff === null) === (amountOff === null)) throw new ValidationError("Choisissez une réduction : un pourcentage ou un montant.");
  if (percentOff !== null && (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > PROMO_LIMITS.percentMax)) {
    throw new ValidationError(`Le pourcentage doit être entre 1 et ${PROMO_LIMITS.percentMax} %.`);
  }
  if (amountOff !== null && (!Number.isInteger(amountOff) || amountOff < 1 || amountOff > PROMO_LIMITS.amountMax)) throw new ValidationError("Montant de réduction invalide.");
  const endsOn = input.endsOn?.trim() || null;
  if (endsOn && !isValidDay(endsOn)) throw new ValidationError("Date de fin invalide.");
  if (endsOn && endsOn < (await localToday(organizationId, now))) throw new ValidationError("La date de fin est déjà passée.");
  const maxUses = input.maxUses ?? null;
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > PROMO_LIMITS.usesMax)) throw new ValidationError("Nombre d'utilisations invalide.");
  const minTotal = input.minTotal ?? null;
  if (minTotal !== null && (!Number.isInteger(minTotal) || minTotal < 0 || minTotal > PROMO_LIMITS.amountMax)) throw new ValidationError("Montant minimum invalide.");
  if ((await prisma.promoCode.count({ where: { organizationId } })) >= MAX_PROMO_CODES) {
    throw new ValidationError(`Vous avez déjà ${MAX_PROMO_CODES} codes. Supprimez-en un d'abord.`);
  }
  let promo;
  try {
    promo = await prisma.promoCode.create({
      data: { organizationId, code, percentOff, amountOff, minTotal: minTotal || null, endsOn, maxUses, oncePerCustomer: input.oncePerCustomer ?? false },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ValidationError(`Le code ${code} existe déjà.`);
    throw error;
  }
  // Statut WhatsApp automatique : le nouveau code est montré à tous les clients (si le commerçant l'a activé).
  const statusQueued = await queuePromoStatus(organizationId, promo.id, now).catch((error) => {
    console.error(`❌ [org:${organizationId}] Statut du code promo non prévu :`, error);
    return false;
  });
  return { ...promo, statusQueued };
}

export async function updatePromoCode(organizationId: string, id: string, input: { active?: boolean | undefined; endsOn?: string | null | undefined }) {
  const found = await prisma.promoCode.findFirst({ where: { id, organizationId } });
  if (!found) throw new NotFoundError("Code introuvable.");
  const endsOn = input.endsOn === undefined ? undefined : input.endsOn?.trim() || null;
  if (endsOn && !isValidDay(endsOn)) throw new ValidationError("Date de fin invalide.");
  return prisma.promoCode.update({
    where: { id },
    data: { ...(input.active !== undefined ? { active: input.active } : {}), ...(endsOn !== undefined ? { endsOn } : {}) },
  });
}

export async function deletePromoCode(organizationId: string, id: string) {
  const { count } = await prisma.promoCode.deleteMany({ where: { id, organizationId } });
  if (!count) throw new NotFoundError("Code introuvable.");
}

/** Vérifie un code pour une commande (sans le consommer). `contactJid` : pour les codes « une fois par client ». */
export async function checkPromo(
  organizationId: string,
  input: { code: string; subtotal: number | null; contactJid?: string | null | undefined; now?: Date | undefined },
): Promise<PromoCheck> {
  const code = normalizePromoCode(input.code) ?? input.code.trim().slice(0, 20).toUpperCase();
  const [promo, today] = await Promise.all([
    prisma.promoCode.findUnique({ where: { organizationId_code: { organizationId, code } } }),
    localToday(organizationId, input.now),
  ]);
  const usedByCustomer = promo?.oncePerCustomer && input.contactJid
    ? (await prisma.order.count({ where: { organizationId, contactJid: input.contactJid, promoCode: promo.code, status: { not: "CANCELLED" } } })) > 0
    : false;
  return evaluatePromo(promo, { code, subtotal: input.subtotal, today, usedByCustomer });
}

/**
 * Compte une utilisation. Avec `enforceLimit`, refuse (false) quand le nombre maximum vient d'être atteint par
 * une autre commande. Sans : la commande a déjà été promise au client (panier de la boutique, commande réactivée).
 */
export async function consumePromo(organizationId: string, code: string, options: { enforceLimit: boolean }): Promise<boolean> {
  const rows = options.enforceLimit
    ? await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE promo_codes SET used_count = used_count + 1, updated_at = NOW()
        WHERE organization_id = ${organizationId} AND code = ${code} AND (max_uses IS NULL OR used_count < max_uses)
        RETURNING id`
    : await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE promo_codes SET used_count = used_count + 1, updated_at = NOW()
        WHERE organization_id = ${organizationId} AND code = ${code}
        RETURNING id`;
  return rows.length > 0;
}

/** Commande annulée : son utilisation du code est rendue. Ne lève jamais. */
export async function releasePromo(organizationId: string, code: string | null): Promise<void> {
  if (!code) return;
  await prisma.$executeRaw`UPDATE promo_codes SET used_count = GREATEST(used_count - 1, 0), updated_at = NOW() WHERE organization_id = ${organizationId} AND code = ${code}`
    .catch((error: unknown) => console.error(`❌ [promos:${organizationId}] Utilisation du code ${code} non rendue :`, error instanceof Error ? error.message : error));
}

/** « NOEL10 : -10 % jusqu'au samedi 31 décembre · 3/50 utilisations » (liste envoyée au propriétaire). */
export function describePromoForOwner(promo: { code: string; percentOff: number | null; amountOff: number | null; minTotal: number | null; endsOn: string | null; maxUses: number | null; usedCount: number; oncePerCustomer: boolean }): string {
  return [
    `*${promo.code}* : ${promoLabel(promo)}`,
    promo.minTotal ? `dès ${new Intl.NumberFormat("fr-FR").format(promo.minTotal).replace(/\s/g, " ")} FCFA` : null,
    promo.endsOn ? `jusqu'au ${formatDay(promo.endsOn)} inclus` : "sans date de fin",
    promo.maxUses !== null ? `${promo.usedCount}/${promo.maxUses} utilisations` : `${promo.usedCount} utilisation${promo.usedCount > 1 ? "s" : ""}`,
    promo.oncePerCustomer ? "une fois par client" : null,
  ].filter(Boolean).join(" · ");
}
