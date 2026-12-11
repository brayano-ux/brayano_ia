import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { ensureConversationForJid, recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { messageCustomer } from "../notifications/customer-message.js";
import { notifyOwner } from "../owner-control/owner-alerts.js";
import { customerLabel } from "../notifications/push.service.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";
import { isValidTimezone } from "./availability.js";
import { formatSlotLabel } from "./booking.js";

/**
 * Le client est tenu au courant de SON rendez-vous, dans sa conversation avec l'entreprise :
 *  - quand le propriétaire le note, le déplace ou l'annule (tableau de bord ou commande WhatsApp) ;
 *  - il peut répondre « OUI » au rappel pour confirmer, ou « ANNULER » pour libérer le créneau.
 * Textes fixes, sans IA : rien n'est promis que le serveur n'a pas fait.
 */

export type AppointmentChange = "booked" | "moved" | "cancelled";

function firstName(name: string | null | undefined) {
  const first = name?.trim().split(/\s+/)[0];
  return first ? ` ${first}` : "";
}

export function buildAppointmentUpdateText(input: {
  change: AppointmentChange;
  name: string | null;
  business: string;
  startsAt: Date;
  previousStartsAt?: Date | null;
  timezone: string;
  service: string | null;
  remindersEnabled: boolean;
}): string {
  const hello = `Bonjour${firstName(input.name)}`;
  const when = formatSlotLabel(input.startsAt, input.timezone);
  const service = input.service?.trim() ? ` (${input.service.trim()})` : "";
  if (input.change === "booked") {
    return `📅 ${hello}, votre rendez-vous chez *${input.business}* est noté : *${when}*${service}.\n${input.remindersEnabled ? "Vous recevrez un rappel la veille. " : ""}Pour le changer, répondez simplement à ce message.`;
  }
  if (input.change === "moved") {
    const before = input.previousStartsAt ? ` (au lieu de ${formatSlotLabel(input.previousStartsAt, input.timezone)})` : "";
    return `🔁 ${hello}, votre rendez-vous chez *${input.business}* a été déplacé : *${when}*${before}${service}.\nSi ce nouvel horaire ne vous convient pas, répondez à ce message.`;
  }
  return `❌ ${hello}, votre rendez-vous chez *${input.business}* du *${when}* est annulé.\nPour en reprendre un, répondez simplement à ce message.`;
}

/**
 * Relie un rendez-vous au client dont on connaît le numéro : sa conversation est créée s'il n'a jamais écrit.
 * Il pourra ainsi recevoir la confirmation et les rappels.
 */
export async function linkCustomerByPhone(organizationId: string, phone: string | null) {
  if (!phone) return null;
  const contactJid = `${phone}@s.whatsapp.net`;
  const { conversationId } = await ensureConversationForJid(organizationId, contactJid);
  return { contactJid, conversationId };
}

async function agendaContext(organizationId: string) {
  const [organization, settings] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
    prisma.appointmentSettings.findUnique({ where: { organizationId }, select: { timezone: true, remindersEnabled: true } }),
  ]);
  return {
    business: organization?.name ?? "notre entreprise",
    timezone: settings?.timezone && isValidTimezone(settings.timezone) ? settings.timezone : "Africa/Douala",
    remindersEnabled: settings?.remindersEnabled !== false,
  };
}

/** Prévient le client d'un changement fait par le propriétaire. Ne lève jamais ; vrai si le message est parti. */
export async function messageAppointmentCustomer(
  appointment: { id: string; organizationId: string; conversationId: string | null; contactJid: string | null; contactName: string | null; startsAt: Date; service: string | null },
  change: AppointmentChange,
  previousStartsAt?: Date | null,
): Promise<boolean> {
  if (!appointment.conversationId || !appointment.contactJid) return false;
  try {
    const context = await agendaContext(appointment.organizationId);
    const text = buildAppointmentUpdateText({ change, name: appointment.contactName, startsAt: appointment.startsAt, previousStartsAt: previousStartsAt ?? null, service: appointment.service, ...context });
    return await messageCustomer(appointment, text, { kind: "appointment_update", change, appointmentId: appointment.id });
  } catch (error) {
    console.error(`❌ [org:${appointment.organizationId}] Message de rendez-vous au client non envoyé :`, error);
    return false;
  }
}

// ------------------------------------------------------------------ réponse au rappel

/** Le rappel invite à répondre OUI ou ANNULER : une réponse courte de ce genre est comprise sans IA. */
export function parseReminderReply(text: string | null | undefined): "confirm" | "cancel" | null {
  const clean = (text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[!.,;:?*'’"()\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || clean.length > 60) return null;
  if (/^(je )?(veux )?(annule[rsz]?|annulation|j annule)( (le|mon|svp|s il vous plait|merci|le rendez vous|mon rendez vous|rdv|mon rdv))*$/.test(clean)) return "cancel";
  if (/^(oui|ok|okay|d accord|daccord|yes|je confirme|confirme|confirmer|c est confirme|je serai la|j y serai|👍|✅)( (oui|merci|je confirme|je serai la|c est bon|a demain|a tout a l heure|bien sur|svp|👍))*$/u.test(clean)) return "confirm";
  return null;
}

/** Un rappel est « récent » pendant 30 heures : au-delà, un « oui » parle sans doute d'autre chose. */
const REPLY_WINDOW_MS = 30 * 3600_000;

/**
 * Réponse du client au rappel de son rendez-vous : « OUI » le confirme, « ANNULER » l'annule et prévient le
 * propriétaire. Renvoie true si le message a été traité ici (l'agent IA ne répond pas en plus).
 */
export async function tryHandleReminderReply(
  context: { organizationId: string; instance: WhatsAppProvider; conversation: { id: string } },
  message: IncomingWhatsAppMessage,
  now = new Date(),
): Promise<boolean> {
  const intent = parseReminderReply(message.text);
  if (!intent) return false;
  const { organizationId, conversation } = context;
  const since = new Date(now.getTime() - REPLY_WINDOW_MS);
  const appointment = await prisma.appointment.findFirst({
    where: {
      organizationId,
      conversationId: conversation.id,
      status: "BOOKED",
      startsAt: { gt: now },
      OR: [{ reminderSentAt: { gte: since } }, { sameDayReminderSentAt: { gte: since } }],
    },
    orderBy: { startsAt: "asc" },
  });
  if (!appointment) return false;
  // Seulement en réponse directe au rappel : un « oui » à une autre question de l'agent ne confirme rien.
  const lastOutbound = await prisma.message.findFirst({
    where: { conversationId: conversation.id, direction: "OUTBOUND" },
    orderBy: { createdAt: "desc" },
    select: { aiMeta: true },
  });
  if ((lastOutbound?.aiMeta as { kind?: unknown } | null)?.kind !== "appointment_reminder") return false;
  if (intent === "confirm" && appointment.confirmedAt) return false; // déjà confirmé : l'agent répond normalement

  const { business, timezone } = await agendaContext(organizationId);
  const when = formatSlotLabel(appointment.startsAt, timezone);
  let text: string;
  if (intent === "confirm") {
    await prisma.appointment.updateMany({ where: { id: appointment.id, status: "BOOKED" }, data: { confirmedAt: now } });
    text = `✅ Merci${firstName(appointment.contactName)}, c'est confirmé : à *${when}* chez *${business}* !`;
  } else {
    const cancelled = await prisma.appointment.updateMany({ where: { id: appointment.id, status: "BOOKED" }, data: { status: "CANCELLED" } });
    if (!cancelled.count) return false;
    text = `C'est noté${firstName(appointment.contactName)} : votre rendez-vous du *${when}* est annulé. Quand vous voulez en reprendre un, écrivez-nous simplement ici.`;
    notifyOwner(organizationId, {
      category: "appointments",
      title: `📅 Rendez-vous annulé par ${customerLabel(appointment.contactName, appointment.contactPhone ?? appointment.contactJid?.split("@")[0] ?? null)}`,
      body: `${when}${appointment.service ? ` · ${appointment.service}` : ""} : le client a répondu « annuler » au rappel. Le créneau est libre.`,
      url: "#/rendez-vous",
      tag: `appointment-${appointment.id}`,
    }, { conversationId: conversation.id });
  }
  await withConversationSendLock(conversation.id, async () => {
    await context.instance.sendMessage(message.fromJid, text);
    await recordOutboundMessage({ conversationId: conversation.id, text, author: "AI", aiMeta: { kind: "appointment_reply", intent, appointmentId: appointment.id } });
  }).catch((error) => console.error(`❌ [org:${organizationId}] Réponse au rappel non envoyée :`, error));
  return true;
}
