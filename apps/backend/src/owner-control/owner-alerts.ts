import { prisma } from "../database/client.js";
import { whatsappSender } from "../notifications/customer-message.js";
import { notifyOrganizationPush, notifyUserPush, type PushMessage } from "../notifications/push.service.js";
import { conversationAssignee } from "../team/assignee.js";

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
  return sendAlert(organizationId, await ownerRecipients(organizationId), text);
}

async function sendAlert(organizationId: string, recipients: string[], text: string): Promise<number> {
  const sender = whatsappSender();
  if (!sender.isConnected(organizationId)) return 0;
  let delivered = 0;
  for (const [index, jid] of recipients.entries()) {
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

async function whatsappAlertsEnabled(organizationId: string): Promise<boolean> {
  const settings = await prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { ownerAlertsEnabled: true } });
  return settings?.ownerAlertsEnabled !== false;
}

/**
 * Prévient une personne de l'équipe : notification sur ses appareils et message WhatsApp sur son numéro
 * (si elle en a donné un et que les alertes WhatsApp sont actives). Ne lève jamais ; renvoie le nombre d'envois réussis.
 */
export async function alertTeamMember(organizationId: string, member: { id: string; whatsappNumber: string | null }, message: PushMessage): Promise<number> {
  try {
    const [pushed, onWhatsApp] = await Promise.all([
      notifyUserPush(member.id, message),
      member.whatsappNumber && (await whatsappAlertsEnabled(organizationId))
        ? sendAlert(organizationId, [`${member.whatsappNumber}@s.whatsapp.net`], `${message.title}\n${message.body}`)
        : Promise.resolve(0),
    ]);
    return pushed + onWhatsApp;
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Alerte au membre de l'équipe ignorée :`, error);
    return 0;
  }
}

export interface AlertRouting {
  /** Conversation concernée : si le client est confié à un membre de l'équipe, c'est lui qui est prévenu. */
  conversationId?: string | null | undefined;
}

async function dispatchAlert(organizationId: string, message: PushMessage, routing: AlertRouting) {
  const assignee = await conversationAssignee(organizationId, routing.conversationId).catch(() => null);
  if (assignee?.role === "ADMIN") {
    // Confié au propriétaire (ou à un autre administrateur) : ses appareils seulement, et ses numéros de gestion.
    await Promise.all([notifyUserPush(assignee.id, message), alertOwnerOnWhatsApp(organizationId, `${message.title}\n${message.body}`)]);
    return;
  }
  // Confié à un employé : lui seul est prévenu. S'il ne peut être joint nulle part, le propriétaire prend le relais.
  if (assignee && (await alertTeamMember(organizationId, assignee, message)) > 0) return;
  await Promise.all([notifyOrganizationPush(organizationId, message), alertOwnerOnWhatsApp(organizationId, `${message.title}\n${message.body}`)]);
}

/**
 * Prévient le propriétaire partout à la fois : notification sur ses appareils et message WhatsApp.
 * Pour les événements où un client attend une action (commande, rendez-vous, client qui veut une personne…).
 * Avec `routing.conversationId`, un client confié à un employé : l'alerte va à cet employé à la place.
 */
export function notifyOwner(organizationId: string, message: PushMessage, routing: AlertRouting = {}): void {
  void dispatchAlert(organizationId, message, routing).catch((error) => console.error(`❌ [org:${organizationId}] Alerte ignorée :`, error));
}
