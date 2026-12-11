import { formatAmount } from "../orders/order-logic.js";

/**
 * Codes promo : règles pures (aucun accès à la base). Le serveur calcule toujours lui-même la réduction ;
 * l'agent IA ne fait que transmettre le code que le client a donné.
 */

export const PROMO_LIMITS = { percentMax: 90, amountMax: 100_000_000, usesMax: 100_000 } as const;

/** « noël 10 » → « NOEL10 ». Null si ce n'est pas un code possible (3 à 20 lettres, chiffres, - ou _). */
export function normalizePromoCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[\s.]/g, "");
  return /^[A-Z0-9_-]{3,20}$/.test(code) ? code : null;
}

export interface PromoRule {
  code: string;
  percentOff: number | null;
  amountOff: number | null;
  minTotal: number | null;
  endsOn: string | null;
  maxUses: number | null;
  usedCount: number;
  oncePerCustomer: boolean;
  active: boolean;
}

export type PromoRefusal = "unknown" | "expired" | "used_up" | "min_total" | "already_used";

export type PromoCheck =
  /** discount / total null : prix inconnus, la réduction sera calculée par l'entreprise. */
  | { ok: true; code: string; discount: number | null; total: number | null }
  | { ok: false; code: string; reason: PromoRefusal; minTotal?: number | undefined; endsOn?: string | undefined };

/** « -10 % » ou « -2 000 FCFA ». */
export function promoLabel(promo: Pick<PromoRule, "percentOff" | "amountOff">): string {
  if (promo.percentOff) return `-${promo.percentOff} %`;
  return `-${formatAmount(promo.amountOff ?? 0)}`;
}

/** État affiché au propriétaire. */
export function promoStatus(promo: PromoRule, today: string): "active" | "paused" | "expired" | "used_up" {
  if (!promo.active) return "paused";
  if (promo.endsOn && promo.endsOn < today) return "expired";
  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) return "used_up";
  return "active";
}

export function evaluatePromo(
  promo: PromoRule | null,
  input: { code: string; subtotal: number | null; today: string; usedByCustomer?: boolean | undefined },
): PromoCheck {
  const code = promo?.code ?? input.code;
  if (!promo || !promo.active) return { ok: false, code, reason: "unknown" };
  if (promo.endsOn && promo.endsOn < input.today) return { ok: false, code, reason: "expired", endsOn: promo.endsOn };
  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) return { ok: false, code, reason: "used_up" };
  if (promo.oncePerCustomer && input.usedByCustomer) return { ok: false, code, reason: "already_used" };
  if (promo.minTotal && input.subtotal !== null && input.subtotal < promo.minTotal) return { ok: false, code, reason: "min_total", minTotal: promo.minTotal };
  if (input.subtotal === null) return { ok: true, code, discount: null, total: null };
  const discount = promo.percentOff
    ? Math.round((input.subtotal * promo.percentOff) / 100)
    : Math.min(promo.amountOff ?? 0, input.subtotal);
  return { ok: true, code, discount, total: input.subtotal - discount };
}

const DAY = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", timeZone: "UTC" });
const dayLabel = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? DAY.format(new Date(`${day}T12:00:00Z`)) : day);

/** Pourquoi le code est refusé, en français (boutique) puis en anglais (conversation : « fr / en »). */
export function describePromoRefusal(check: Extract<PromoCheck, { ok: false }>): { fr: string; en: string } {
  const code = check.code;
  switch (check.reason) {
    case "expired":
      return { fr: `Le code ${code} a expiré (valable jusqu'au ${dayLabel(check.endsOn ?? "")}).`, en: `The code ${code} has expired.` };
    case "used_up":
      return { fr: `Le code ${code} n'est plus disponible : toutes ses utilisations ont été prises.`, en: `The code ${code} is no longer available.` };
    case "min_total":
      return { fr: `Le code ${code} est valable dès ${formatAmount(check.minTotal ?? 0)} d'achat.`, en: `The code ${code} needs a minimum order of ${formatAmount(check.minTotal ?? 0)}.` };
    case "already_used":
      return { fr: `Vous avez déjà utilisé le code ${code} : il ne sert qu'une fois par client.`, en: `You have already used the code ${code}.` };
    default:
      return { fr: `Le code ${code} n'est pas valable.`, en: `The code ${code} is not valid.` };
  }
}

/** Ligne « 🎁 Code NOEL10 : -2 500 FCFA » des récapitulatifs (réduction inconnue : calculée par l'entreprise). */
export function promoLine(promo: { code: string; discount: number | null }): string {
  return promo.discount !== null
    ? `🎁 Code ${promo.code} : -${formatAmount(promo.discount)}`
    : `🎁 Code ${promo.code} : réduction appliquée par la boutique`;
}
