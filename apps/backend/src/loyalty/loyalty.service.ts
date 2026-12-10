import { z } from "zod";
import { prisma } from "../database/client.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";

/**
 * Carte de fidélité : chaque commande LIVRÉE compte un achat ; tous les N achats, le client gagne le cadeau choisi
 * par le commerçant (« 1 article offert », « -20 % »). Le commerçant marque le cadeau « utilisé » sur une commande.
 * Le compte vient de la base, jamais de l'IA : l'agent ne fait que le répéter.
 */

export const loyaltySettingsInput = z.object({
  enabled: z.boolean().optional(),
  purchasesNeeded: z.number().int().min(2).max(50).optional(),
  reward: z.string().trim().min(1, "Décrivez le cadeau.").max(120).optional(),
  winbackEnabled: z.boolean().optional(),
  winbackDays: z.number().int().min(7).max(365).optional(),
  winbackOffer: z.string().trim().max(160).nullable().optional(),
});

export async function getLoyaltySettings(organizationId: string) {
  return prisma.loyaltySettings.upsert({ where: { organizationId }, update: {}, create: { organizationId } });
}

export async function updateLoyaltySettings(organizationId: string, body: unknown) {
  const parsed = loyaltySettingsInput.safeParse(body);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Réglage invalide.");
  await getLoyaltySettings(organizationId);
  const data = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
  if (typeof data.winbackOffer === "string" && !data.winbackOffer) data.winbackOffer = null;
  return prisma.loyaltySettings.update({ where: { organizationId }, data });
}

export interface LoyaltyStatus {
  purchases: number;
  needed: number;
  /** Achats comptés sur la carte en cours (0 à needed - 1). */
  progress: number;
  earned: number;
  used: number;
  available: number;
  reward: string;
}

export function loyaltyStatusOf(purchases: number, used: number, settings: { purchasesNeeded: number; reward: string }): LoyaltyStatus {
  const needed = Math.max(2, settings.purchasesNeeded);
  const earned = Math.floor(purchases / needed);
  return { purchases, needed, progress: purchases % needed, earned, used, available: Math.max(0, earned - used), reward: settings.reward };
}

/** Statut de fidélité de plusieurs clients d'un coup (liste des commandes). Vide si la carte n'est pas activée. */
export async function loyaltyStatuses(organizationId: string, contactJids: string[]): Promise<Map<string, LoyaltyStatus>> {
  const result = new Map<string, LoyaltyStatus>();
  const jids = [...new Set(contactJids.filter(Boolean))];
  if (!jids.length) return result;
  const settings = await prisma.loyaltySettings.findUnique({ where: { organizationId } });
  if (!settings?.enabled) return result;
  const [delivered, redeemed] = await Promise.all([
    prisma.order.groupBy({ by: ["contactJid"], where: { organizationId, status: "DELIVERED", contactJid: { in: jids } }, _count: { _all: true } }),
    prisma.loyaltyRedemption.groupBy({ by: ["contactJid"], where: { organizationId, contactJid: { in: jids } }, _count: { _all: true } }),
  ]);
  const used = new Map(redeemed.map((row) => [row.contactJid, row._count._all]));
  const bought = new Map(delivered.map((row) => [row.contactJid!, row._count._all]));
  for (const jid of jids) result.set(jid, loyaltyStatusOf(bought.get(jid) ?? 0, used.get(jid) ?? 0, settings));
  return result;
}

export async function loyaltyStatus(organizationId: string, contactJid: string): Promise<LoyaltyStatus | null> {
  return (await loyaltyStatuses(organizationId, [contactJid])).get(contactJid) ?? null;
}

/** Le commerçant a appliqué le cadeau à une commande. */
export async function redeemReward(organizationId: string, orderId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, organizationId }, select: { id: true, contactJid: true } });
  if (!order) throw new NotFoundError("Commande introuvable.");
  if (!order.contactJid) throw new ValidationError("Ce client n'a pas de carte de fidélité (commande sans WhatsApp).");
  const status = await loyaltyStatus(organizationId, order.contactJid);
  if (!status?.available) throw new ValidationError("Ce client n'a pas de cadeau disponible.");
  await prisma.loyaltyRedemption.create({ data: { organizationId, contactJid: order.contactJid, orderId: order.id } });
  return loyaltyStatus(organizationId, order.contactJid);
}

/** Ligne ajoutée au message « commande livrée ». */
export function deliveredLoyaltyLine(status: LoyaltyStatus): string {
  if (status.purchases > 0 && status.progress === 0) {
    return `🎁 Bravo ! Votre carte de fidélité est complète : *${status.reward}* sur votre prochaine commande. Dites-le simplement en commandant.`;
  }
  const left = status.needed - status.progress;
  return `⭐ Carte de fidélité : ${status.progress}/${status.needed} achat${status.progress > 1 ? "s" : ""}. Encore ${left} et vous gagnez *${status.reward}*.`;
}

/** Section du prompt de l'agent : ce que l'agent sait de la carte de fidélité de CE client et d'une offre de retour. */
export async function loadLoyaltyPromptSection(organizationId: string, contactJid: string, now = new Date()): Promise<string | null> {
  const settings = await prisma.loyaltySettings.findUnique({ where: { organizationId } });
  if (!settings) return null;
  const lines: string[] = [];
  if (settings.enabled) {
    const status = await loyaltyStatus(organizationId, contactJid);
    if (status) {
      lines.push(`Carte de fidélité de l'entreprise : tous les ${status.needed} achats livrés, le client gagne « ${status.reward} ».`);
      lines.push(`Ce client : ${status.progress}/${status.needed} achats sur sa carte en cours${status.available ? ` ; il a ${status.available > 1 ? `${status.available} cadeaux disponibles` : "1 cadeau disponible"} (« ${status.reward} »)` : " ; aucun cadeau disponible pour le moment"}.`);
    }
  }
  const winback = await prisma.customerWinback.findFirst({
    where: { organizationId, contactJid, sentAt: { gte: new Date(now.getTime() - 14 * 24 * 3600_000) } },
    orderBy: { sentAt: "desc" },
  });
  if (winback?.offer) lines.push(`Une offre de retour a été envoyée à ce client récemment : « ${winback.offer} ». Elle reste valable s'il commande maintenant.`);
  if (!lines.length) return null;
  return `FIDÉLITÉ
${lines.join("\n")}
Règles : n'en parle que si le client en parle ou s'il commande ; ne promets jamais d'autre cadeau ni de remise que ceux écrits ici. Si le client veut utiliser son cadeau, dis que c'est noté et que l'entreprise l'appliquera à sa commande.`;
}
