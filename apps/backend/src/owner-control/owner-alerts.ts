import { prisma } from "../database/client.js";
import { whatsappSender } from "../notifications/customer-message.js";
import { notifyOrganizationPush, type PushMessage } from "../notifications/push.service.js";

/**
 * Alertes WhatsApp au propriétaire : nouvelle commande, rendez-vous pris ou annulé, client qui veut parler à une
 * personne… Elles partent du numéro de l'entreprise vers ses numéros de gestion, et dans la discussion « Moi » si
 * elle est activée : le propriétaire les voit là où il regarde vraiment, sans ouvrir le tableau de bord.
 */

const PAUSE_BETWEEN_SENDS_MS = 1_500;
let pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Réservé aux tests. */
export function setOwnerAlertPauseForTests(value: ((ms: number) => Promise<void>) | null) {
  pause = value ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** Les discussions WhatsApp du propriétaire : ses numéros de gestion, et la discussion « Moi » si elle est activée. */
export async function ownerRecipients(organizationId: string): Promise<string[]> {
  const [managers, settings, account] = await Promise.all([
    prisma.managerNumber.findMany({ where: { organizationId }, select: { whatsappNumber: true }, orderBy: { createdAt: "asc" } }),
    prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { selfChatEnabled: true } }),
    prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { phoneNumber: true } }),
  ]);
  const recipients = managers.map((row) => `${row.whatsappNumber}@s.whatsapp.net`);
  const ownNumber = account?.phoneNumber?.split("@")[0]?.split(":")[0]?.replace(/\D/g, "");
  if (settings?.selfChatEnabled && ownNumber) recipients.push(`${ownNumber}@s.whatsapp.net`);
  return [...new Set(recipients)];
}

/** Envoie le texte au propriétaire sur WhatsApp. Ne lève jamais ; renvoie le nombre de discussions servies. */
export async function sendToOwner(organizationId: string, text: string): Promise<number> {
  const sender = whatsappSender();
  if (!sender.isConnected(organizationId)) return 0;
  let delivered = 0;
  for (const [index, jid] of (await ownerRecipients(organizationId)).entries()) {
    if (index) await pause(PAUSE_BETWEEN_SENDS_MS);
    try {
      await sender.send(organizationId, jid, text);
      delivered += 1;
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Alerte WhatsApp au propriétaire non envoyée :`, (error as Error)?.message ?? error);
    }
  }
  return delivered;
}

/** Alerte au propriétaire (si le réglage « Alertes sur WhatsApp » est actif). Ne lève jamais. */
export async function alertOwnerOnWhatsApp(organizationId: string, text: string): Promise<number> {
  try {
    const settings = await prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { ownerAlertsEnabled: true } });
    if (settings?.ownerAlertsEnabled === false) return 0;
    return await sendToOwner(organizationId, text);
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Alerte WhatsApp au propriétaire ignorée :`, error);
    return 0;
  }
}

/**
 * Prévient le propriétaire partout à la fois : notification sur ses appareils et message WhatsApp.
 * Pour les événements où un client attend une action (commande, rendez-vous, client qui veut une personne…).
 */
export function notifyOwner(organizationId: string, message: PushMessage): void {
  void notifyOrganizationPush(organizationId, message);
  void alertOwnerOnWhatsApp(organizationId, `${message.title}\n${message.body}`);
}
