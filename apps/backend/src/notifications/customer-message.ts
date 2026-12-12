import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { getWhatsAppAccountStatus, sendWhatsAppDocumentForOrg, sendWhatsAppMessageForOrg } from "../whatsapp/whatsapp.registry.js";

/**
 * Envoi d'un message WhatsApp fixe (sans IA) depuis le numéro de l'entreprise : suivi de commande, changement de
 * rendez-vous, alerte au propriétaire. Un seul point d'envoi, remplaçable dans les tests.
 */

export interface CustomerDocument {
  data: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string | undefined;
}

export interface WhatsAppSender {
  isConnected: (organizationId: string) => boolean;
  send: (organizationId: string, jid: string, text: string) => Promise<void>;
  sendDocument?: (organizationId: string, jid: string, document: CustomerDocument) => Promise<void>;
}

const defaultSender: WhatsAppSender = {
  isConnected: (organizationId) => getWhatsAppAccountStatus(organizationId) === "CONNECTED",
  send: (organizationId, jid, text) => sendWhatsAppMessageForOrg(organizationId, jid, text),
  sendDocument: (organizationId, jid, document) => sendWhatsAppDocumentForOrg(organizationId, jid, document),
};
let sender: WhatsAppSender = defaultSender;

export function whatsappSender(): WhatsAppSender {
  return sender;
}

/** Réservé aux tests. */
export function setWhatsAppSenderForTests(value: WhatsAppSender | null) {
  sender = value ?? defaultSender;
}

/**
 * Écrit au client dans SA conversation avec l'entreprise (là où il a commandé ou pris rendez-vous), et garde le
 * message dans la boîte de réception. Jamais à un client qui a répondu STOP. Ne lève jamais ; vrai si le message est parti.
 */
export async function messageCustomer(
  target: { organizationId: string; conversationId: string | null; contactJid: string | null },
  text: string,
  meta: Record<string, string>,
): Promise<boolean> {
  const { organizationId, conversationId, contactJid } = target;
  if (!conversationId || !contactJid || !sender.isConnected(organizationId)) return false;
  try {
    const contact = await prisma.contact.findUnique({ where: { organizationId_whatsappJid: { organizationId, whatsappJid: contactJid } }, select: { optedOut: true } });
    if (contact?.optedOut) return false;
    return await withConversationSendLock(conversationId, async () => {
      await sender.send(organizationId, contactJid, text);
      await recordOutboundMessage({ conversationId, text, author: "HUMAN", aiMeta: meta }).catch((error) => {
        console.error(`❌ [org:${organizationId}] Message au client envoyé mais non enregistré :`, error);
      });
      return true;
    });
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Message au client non envoyé :`, error);
    return false;
  }
}

/**
 * Envoie un document (reçu PDF) au client dans sa conversation ; la boîte de réception garde `inboxText`.
 * Mêmes garde-fous que messageCustomer. Ne lève jamais ; vrai si le document est parti.
 */
export async function sendDocumentToCustomer(
  target: { organizationId: string; conversationId: string | null; contactJid: string | null },
  document: CustomerDocument,
  inboxText: string,
  meta: Record<string, string>,
): Promise<boolean> {
  const { organizationId, conversationId, contactJid } = target;
  if (!conversationId || !contactJid || !sender.sendDocument || !sender.isConnected(organizationId)) return false;
  try {
    const contact = await prisma.contact.findUnique({ where: { organizationId_whatsappJid: { organizationId, whatsappJid: contactJid } }, select: { optedOut: true } });
    if (contact?.optedOut) return false;
    return await withConversationSendLock(conversationId, async () => {
      await sender.sendDocument!(organizationId, contactJid, document);
      await recordOutboundMessage({ conversationId, text: inboxText, author: "HUMAN", aiMeta: meta }).catch((error) => {
        console.error(`❌ [org:${organizationId}] Document envoyé au client mais non enregistré :`, error);
      });
      return true;
    });
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Document au client non envoyé :`, error);
    return false;
  }
}
