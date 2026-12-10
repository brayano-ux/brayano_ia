import { randomInt } from "node:crypto";
import { env } from "../config/env.js";
import { prisma } from "../database/client.js";

/**
 * Parrainage entre commerçants : chaque entreprise a un code à partager. Quand une entreprise inscrite avec ce code
 * paie son PREMIER abonnement, le parrain gagne un mois offert (une seule fois par filleul) :
 * - abonnement en cours : son échéance recule de 30 jours ;
 * - abonnement terminé : il est réactivé pour 30 jours ;
 * - jamais abonné (ou formule sur mesure) : 30 jours mis de côté, ajoutés à son prochain abonnement payé.
 */

export const REFERRAL_REWARD_DAYS = 30;
const DAY_MS = 24 * 3600_000;
/** Sans lettres ni chiffres qui se confondent (0/O, 1/I/L). */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function normalizeReferralCode(raw: string | null | undefined): string | null {
  const code = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return code.length >= 4 && code.length <= 12 ? code : null;
}

function newCode() {
  return Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

export async function ensureReferralCode(organizationId: string): Promise<string> {
  const existing = await prisma.organization.findUnique({ where: { id: organizationId }, select: { referralCode: true } });
  if (existing?.referralCode) return existing.referralCode;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = newCode();
    try {
      const updated = await prisma.organization.updateMany({ where: { id: organizationId, referralCode: null }, data: { referralCode: code } });
      if (updated.count) return code;
      const again = await prisma.organization.findUnique({ where: { id: organizationId }, select: { referralCode: true } });
      if (again?.referralCode) return again.referralCode;
    } catch {
      // code déjà pris par une autre entreprise : on en tire un autre
    }
  }
  throw new Error("Impossible de créer un code de parrainage.");
}

/** Lien d'inscription à partager. */
export function referralLink(code: string) {
  const base = (env.CLIENT_DASHBOARD_URL || env.APP_URL).replace(/\/+$/, "");
  return `${base}/?parrain=${encodeURIComponent(code)}#/inscription`;
}

export async function getReferralOverview(organizationId: string) {
  const code = await ensureReferralCode(organizationId);
  const [referrals, rewarded, organization] = await Promise.all([
    prisma.organization.count({ where: { referredById: organizationId } }),
    prisma.organization.count({ where: { referredById: organizationId, referralRewardedAt: { not: null } } }),
    prisma.organization.findUnique({ where: { id: organizationId }, select: { referralCreditDays: true } }),
  ]);
  return { code, link: referralLink(code), referrals, rewarded, pendingDays: organization?.referralCreditDays ?? 0, rewardDays: REFERRAL_REWARD_DAYS };
}

/** Entreprise du parrain pour un code saisi à l'inscription (null si inconnu). */
export async function findReferrer(code: string | null | undefined): Promise<string | null> {
  const clean = normalizeReferralCode(code);
  if (!clean) return null;
  const referrer = await prisma.organization.findUnique({ where: { referralCode: clean }, select: { id: true, platformSuspended: true } });
  return referrer && !referrer.platformSuspended ? referrer.id : null;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Db = Tx | typeof prisma;

/** Jours offerts en attente pour CETTE entreprise : à ajouter à l'échéance de l'abonnement qu'elle vient de payer. Remis à zéro. */
export async function takeReferralCreditDays(db: Db, organizationId: string): Promise<number> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { referralCreditDays: true } });
  const days = organization?.referralCreditDays ?? 0;
  if (days > 0) await db.organization.updateMany({ where: { id: organizationId, referralCreditDays: days }, data: { referralCreditDays: 0 } });
  return days;
}

/**
 * À appeler quand une entreprise vient de payer un abonnement : si elle a un parrain et que la récompense n'a pas
 * encore été donnée, le parrain gagne son mois. Renvoie l'id du parrain récompensé (ou null).
 */
export async function rewardReferrer(db: Db, refereeId: string, now = new Date()): Promise<string | null> {
  const referee = await db.organization.findUnique({ where: { id: refereeId }, select: { referredById: true, referralRewardedAt: true } });
  if (!referee?.referredById || referee.referralRewardedAt) return null;
  const claimed = await db.organization.updateMany({ where: { id: refereeId, referralRewardedAt: null }, data: { referralRewardedAt: now } });
  if (!claimed.count) return null;

  const referrerId = referee.referredById;
  const bonus = REFERRAL_REWARD_DAYS * DAY_MS;
  const subscription = await db.billingSubscription.findUnique({ where: { organizationId: referrerId } });
  if (!subscription || subscription.custom) {
    await db.organization.update({ where: { id: referrerId }, data: { referralCreditDays: { increment: REFERRAL_REWARD_DAYS } } });
  } else if (subscription.status === "ACTIVE" && subscription.expiresAt > now) {
    await db.billingSubscription.update({ where: { organizationId: referrerId }, data: { expiresAt: new Date(subscription.expiresAt.getTime() + bonus), expiringNoticeSentAt: null } });
  } else {
    await db.billingSubscription.update({
      where: { organizationId: referrerId },
      data: { status: "ACTIVE", periodStartedAt: now, messagesUsed: 0, expiresAt: new Date(now.getTime() + bonus), expiringNoticeSentAt: null },
    });
  }
  return referrerId;
}
