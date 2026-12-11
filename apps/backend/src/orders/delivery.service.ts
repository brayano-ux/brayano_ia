import { z } from "zod";
import { messageCustomer } from "../notifications/customer-message.js";
import { prisma } from "../database/client.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber } from "../shared/phone.js";
import { REVIEW_REQUEST_LINE } from "../reviews/reviews.service.js";
import { releaseStockForOrder, takeStockForOrder } from "../products/stock.service.js";
import { consumePromo, releasePromo } from "../promos/promos.service.js";
import { sendOrderReceipt } from "./receipt.service.js";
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
  status: "CONFIRMED" | "SHIPPED" | "DELIVERED" | "CANCELLED";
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
  if (input.status === "CANCELLED") {
    return `❌ Bonjour${name}, votre commande chez *${input.business}*${items ? ` (${items})` : ""} a été annulée.\nSi c'est une erreur, ou pour commander autre chose, répondez simplement à ce message.`;
  }
  return `📦 Votre commande a été livrée. Merci pour votre confiance${name} ! À très bientôt chez *${input.business}*.`;
}

/** Réservé aux tests (même point d'envoi que les rendez-vous et les alertes). */
export { setWhatsAppSenderForTests as setCustomerSenderForTests } from "../notifications/customer-message.js";
export { messageCustomer as messageOrderCustomer };

/** Ligne « carte de fidélité » ajoutée au message « livrée » (import tardif : le module fidélité dépend des commandes). */
async function deliveredExtra(order: { organizationId: string; contactJid: string | null }): Promise<string | null> {
  if (!order.contactJid) return null;
  const { loyaltyStatus, deliveredLoyaltyLine } = await import("../loyalty/loyalty.service.js");
  const status = await loyaltyStatus(order.organizationId, order.contactJid);
  return status ? deliveredLoyaltyLine(status) : null;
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
  // Annulée : les articles retournent en stock ; réactivée : ils en sortent à nouveau.
  if (changed && input.status === "CANCELLED") {
    await releaseStockForOrder(organizationId, orderId);
    await releasePromo(organizationId, found.promoCode);
  }
  if (changed && found.status === "CANCELLED") {
    await takeStockForOrder(organizationId, orderId, order.items);
    if (found.promoCode) await consumePromo(organizationId, found.promoCode, { enforceLimit: false }).catch(() => false);
  }

  let customerNotified = false;
  // Annulée par le propriétaire (le client qui annule lui-même passe par l'agent, qui lui répond déjà).
  if (changed && (input.status === "CONFIRMED" || input.status === "SHIPPED" || input.status === "DELIVERED" || input.status === "CANCELLED") && found.status !== "DELIVERED") {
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
      customerNotified = await messageCustomer(order, text, { kind: "order_update", status: input.status, orderId });
      if (customerNotified && askReview) await prisma.order.update({ where: { id: orderId }, data: { reviewRequestedAt: now } });
    }
  }
  // Livrée : le reçu part juste après le message « livrée » (une seule fois, s'il n'est pas déjà parti au paiement).
  const receiptSent = changed && input.status === "DELIVERED" ? await sendOrderReceipt(organizationId, orderId, "delivered", now) : false;
  return { order, customerNotified, receiptSent };
}

/** Commande en cours la plus récente d'un client nommé par le propriétaire (« la commande de Paul »). */
export async function findOrderByCustomer(organizationId: string, name: string, statuses: OrderStatusValue[]) {
  return prisma.order.findMany({
    where: { organizationId, status: { in: statuses }, customerName: { contains: name.trim(), mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
}
