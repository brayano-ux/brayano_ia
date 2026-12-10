import { z } from "zod";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber } from "../shared/phone.js";
import { getWhatsAppAccountStatus, sendWhatsAppMessageForOrg } from "../whatsapp/whatsapp.registry.js";
import { REVIEW_REQUEST_LINE } from "../reviews/reviews.service.js";
import { formatAmount } from "./order-logic.js";

/**
 * Suivi de livraison : la commande est confirmée, confiée à un livreur (« en route »), puis livrée.
 * À chaque étape le client peut recevoir un court message WhatsApp (réglage « messages au client »).
 * Pas d'IA : textes fixes, aucune promesse que le serveur n'a pas vérifiée.
 */

export const orderStatusSchema = z.enum(["NEW", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED"]);
export type OrderStatusValue = z.infer<typeof orderStatusSchema>;

/** Étapes possibles depuis chaque statut. Une commande livrée ou annulée ne bouge plus (sauf erreur corrigée : livrée → en route). */
const NEXT: Record<OrderStatusValue, OrderStatusValue[]> = {
  NEW: ["CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED"],
  CONFIRMED: ["SHIPPED", "DELIVERED", "CANCELLED", "NEW"],
  SHIPPED: ["DELIVERED", "CONFIRMED", "CANCELLED"],
  DELIVERED: ["SHIPPED", "CONFIRMED"],
  CANCELLED: ["NEW", "CONFIRMED"],
};

export function canMoveOrder(from: OrderStatusValue, to: OrderStatusValue) {
  return from === to || NEXT[from].includes(to);
}

// ------------------------------------------------------------------ livreurs

const courierInput = z.object({
  name: z.string().trim().min(1, "Donnez le nom du livreur.").max(60),
  phone: z.string().trim().max(30).nullish(),
});

function cleanPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const phone = normalizeWhatsAppNumber(raw);
  if (!phone) throw new ValidationError("Numéro du livreur invalide.");
  return phone;
}

export async function listCouriers(organizationId: string) {
  return prisma.courier.findMany({ where: { organizationId, active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, phone: true } });
}

export async function createCourier(organizationId: string, body: unknown) {
  const parsed = courierInput.safeParse(body);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Livreur invalide.");
  if ((await prisma.courier.count({ where: { organizationId, active: true } })) >= 30) throw new ValidationError("30 livreurs au plus.");
  return prisma.courier.create({
    data: { organizationId, name: parsed.data.name, phone: cleanPhone(parsed.data.phone) },
    select: { id: true, name: true, phone: true },
  });
}

/** Retire un livreur de la liste ; les commandes qu'il a livrées gardent son nom. */
export async function removeCourier(organizationId: string, courierId: string) {
  const { count } = await prisma.courier.updateMany({ where: { id: courierId, organizationId }, data: { active: false } });
  if (!count) throw new NotFoundError("Livreur introuvable.");
}

// ------------------------------------------------------------------ messages au client

type Items = Array<{ quantity?: unknown; name?: unknown }>;

function itemsText(items: unknown) {
  const list = (Array.isArray(items) ? items : []) as Items;
  const text = list
    .slice(0, 4)
    .map((line) => `${typeof line.quantity === "number" ? line.quantity : 1} × ${typeof line.name === "string" ? line.name : "article"}`)
    .join(", ");
  return list.length > 4 ? `${text}…` : text;
}

export function buildOrderUpdateText(input: {
  status: "CONFIRMED" | "SHIPPED" | "DELIVERED";
  business: string;
  customerName: string | null;
  items: unknown;
  total: number | null;
  paid: boolean;
  courier: { name: string; phone: string | null } | null;
}): string {
  const name = input.customerName?.trim() ? ` ${input.customerName.trim().split(/\s+/)[0]}` : "";
  const items = itemsText(input.items);
  if (input.status === "CONFIRMED") {
    return `✅ Bonjour${name}, votre commande chez *${input.business}* est confirmée${items ? ` : ${items}` : ""}.\nNous vous prévenons dès qu'elle part en livraison.`;
  }
  if (input.status === "SHIPPED") {
    const courier = input.courier ? ` avec *${input.courier.name}*${input.courier.phone ? ` (${formatWhatsAppNumber(input.courier.phone)})` : ""}` : "";
    const due = !input.paid && input.total ? `\nMontant à régler à la livraison : *${formatAmount(input.total)}*.` : "";
    return `🛵 Bonne nouvelle${name} ! Votre commande${items ? ` (${items})` : ""} est en route${courier}.${due}`;
  }
  return `📦 Votre commande a été livrée. Merci pour votre confiance${name} ! À très bientôt chez *${input.business}*.`;
}

export interface CustomerSender {
  isConnected: (organizationId: string) => boolean;
  send: (organizationId: string, jid: string, text: string) => Promise<void>;
}

const defaultSender: CustomerSender = {
  isConnected: (organizationId) => getWhatsAppAccountStatus(organizationId) === "CONNECTED",
  send: (organizationId, jid, text) => sendWhatsAppMessageForOrg(organizationId, jid, text),
};
let sender: CustomerSender = defaultSender;
/** Réservé aux tests. */
export function setCustomerSenderForTests(value: CustomerSender | null) {
  sender = value ?? defaultSender;
}

/** Ligne « carte de fidélité » ajoutée au message « livrée » (import tardif : le module fidélité dépend des commandes). */
async function deliveredExtra(order: { organizationId: string; contactJid: string | null }): Promise<string | null> {
  if (!order.contactJid) return null;
  const { loyaltyStatus, deliveredLoyaltyLine } = await import("../loyalty/loyalty.service.js");
  const status = await loyaltyStatus(order.organizationId, order.contactJid);
  return status ? deliveredLoyaltyLine(status) : null;
}

/** Envoie un message au client de la commande. Ne lève jamais ; vrai si le message est parti. */
export async function messageOrderCustomer(
  order: { organizationId: string; conversationId: string | null; contactJid: string | null },
  text: string,
  meta: Record<string, string>,
): Promise<boolean> {
  const { organizationId, conversationId, contactJid } = order;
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

// ------------------------------------------------------------------ changement de statut

export async function changeOrderStatus(
  organizationId: string,
  orderId: string,
  input: { status: OrderStatusValue; courierId?: string | null | undefined },
  now = new Date(),
) {
  const found = await prisma.order.findFirst({ where: { id: orderId, organizationId } });
  if (!found) throw new NotFoundError("Commande introuvable.");
  if (!canMoveOrder(found.status, input.status)) throw new ValidationError("Cette commande ne peut pas passer à ce statut.");

  let courierId = found.courierId;
  if (input.courierId !== undefined) {
    if (input.courierId === null) courierId = null;
    else {
      const courier = await prisma.courier.findFirst({ where: { id: input.courierId, organizationId, active: true }, select: { id: true } });
      if (!courier) throw new ValidationError("Livreur introuvable.");
      courierId = courier.id;
    }
  }

  const changed = found.status !== input.status;
  const order = await prisma.order.update({
    where: { id: orderId },
    data: {
      status: input.status,
      courierId,
      ...(changed && input.status === "SHIPPED" ? { shippedAt: now, deliveredAt: null } : {}),
      ...(changed && input.status === "DELIVERED" ? { deliveredAt: now, ...(found.shippedAt ? {} : { shippedAt: now }) } : {}),
      ...(changed && (input.status === "NEW" || input.status === "CONFIRMED" || input.status === "CANCELLED") ? { shippedAt: null, deliveredAt: null } : {}),
    },
    include: { courier: { select: { id: true, name: true, phone: true } } },
  });

  let customerNotified = false;
  if (changed && (input.status === "CONFIRMED" || input.status === "SHIPPED" || input.status === "DELIVERED") && found.status !== "DELIVERED") {
    const settings = await prisma.orderSettings.findUnique({ where: { organizationId }, select: { customerUpdates: true, reviewRequests: true } });
    if (settings?.customerUpdates !== false) {
      const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
      let text = buildOrderUpdateText({
        status: input.status,
        business: organization?.name ?? "notre boutique",
        customerName: order.customerName,
        items: order.items,
        total: order.total,
        paid: order.paymentStatus === "PAID",
        courier: order.courier,
      });
      if (input.status === "DELIVERED") {
        const extra = await deliveredExtra(order).catch(() => null);
        if (extra) text += `\n\n${extra}`;
      }
      const askReview = input.status === "DELIVERED" && settings?.reviewRequests !== false && !found.reviewRequestedAt;
      if (askReview) text += `\n\n${REVIEW_REQUEST_LINE}`;
      customerNotified = await messageOrderCustomer(order, text, { kind: "order_update", status: input.status, orderId });
      if (customerNotified && askReview) await prisma.order.update({ where: { id: orderId }, data: { reviewRequestedAt: now } });
    }
  }
  return { order, customerNotified };
}

/** Commande en cours la plus récente d'un client nommé par le propriétaire (« la commande de Paul »). */
export async function findOrderByCustomer(organizationId: string, name: string, statuses: OrderStatusValue[]) {
  return prisma.order.findMany({
    where: { organizationId, status: { in: statuses }, customerName: { contains: name.trim(), mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
}
