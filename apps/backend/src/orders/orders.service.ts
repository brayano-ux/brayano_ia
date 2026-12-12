import { z } from "zod";
import { prisma } from "../database/client.js";
import { notifyOwner } from "../owner-control/owner-alerts.js";
import { NotFoundError } from "../shared/errors.js";
import { loyaltyStatuses } from "../loyalty/loyalty.service.js";
import { changeOrderStatus, type OrderStatusValue } from "./delivery.service.js";
import { setPaymentCheckPending } from "../conversations/conversations.service.js";
import type { ActionOutcome } from "../appointments/appointments.service.js";
import { buildOrderCancellationEmail, buildOrderEmail, notifyOrganizationAdmins } from "../notifications/owner-notifications.js";
import { customerLabel } from "../notifications/push.service.js";
import { releaseStockForOrder, takeStockForOrder } from "../products/stock.service.js";
import { sendOrderReceipt } from "./receipt.service.js";
import { describePromoRefusal, type PromoCheck } from "../promos/promo-logic.js";
import { checkPromo, consumePromo, releasePromo } from "../promos/promos.service.js";

/** Code refusé : l'agent l'explique et demande si le client veut commander quand même, sans le code. */
function promoRefusalOutcome(check: Extract<PromoCheck, { ok: false }>) {
  const text = describePromoRefusal(check);
  return {
    appendToReply: null,
    replaceReply: `${text.fr} Voulez-vous que j'enregistre la commande sans ce code ? / ${text.en} Shall I record the order without it?`,
  };
}
import {
  decideOrder,
  decideOrderCancellation,
  describeOrderOutcome,
  formatAmount,
  orderSignature,
  type ContactOrder,
  type OrderRequest,
} from "./order-logic.js";

const STATUS_LABEL: Record<ContactOrder["status"], string> = {
  NEW: "Nouvelle (pas encore confirmée par l'entreprise)",
  CONFIRMED: "Confirmée par l'entreprise",
  SHIPPED: "En route : confiée au livreur",
  DELIVERED: "Livrée",
  CANCELLED: "Annulée",
};

/** Commande la plus récente non annulée de ce client (pour le prompt et les annulations). */
export async function findLatestOpenOrder(organizationId: string, contactJid: string) {
  return prisma.order.findFirst({
    where: { organizationId, contactJid, status: { not: "CANCELLED" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, createdAt: true, items: true, total: true, deliveryAddress: true },
  });
}

export async function getOrderSettings(organizationId: string) {
  return prisma.orderSettings.upsert({ where: { organizationId }, update: {}, create: { organizationId } });
}

export async function updateOrderSettings(organizationId: string, input: { enabled?: boolean | undefined; customerUpdates?: boolean | undefined; reviewRequests?: boolean | undefined; receipts?: boolean | undefined }) {
  await getOrderSettings(organizationId);
  return prisma.orderSettings.update({
    where: { organizationId },
    data: {
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.customerUpdates !== undefined ? { customerUpdates: input.customerUpdates } : {}),
      ...(input.reviewRequests !== undefined ? { reviewRequests: input.reviewRequests } : {}),
      ...(input.receipts !== undefined ? { receipts: input.receipts } : {}),
    },
  });
}

export { orderStatusSchema } from "./delivery.service.js";

export const paymentStatusSchema = z.enum(["UNPAID", "PAID"]);
export const PAYMENT_METHODS = ["Orange Money", "MTN MoMo", "Espèces", "Virement", "Autre"] as const;

/**
 * Commandes de l'entreprise. `proofReceived` : le client a envoyé une capture de paiement pas encore vérifiée
 * (l'assistant ne confirme jamais un paiement : c'est au propriétaire de le marquer « Payée »).
 */
export async function listOrders(organizationId: string, filters: { status?: string | undefined; payment?: "UNPAID" | "PAID" | undefined } = {}) {
  const orders = await prisma.order.findMany({
    where: {
      organizationId,
      ...(filters.status ? { status: filters.status as never } : {}),
      ...(filters.payment ? { paymentStatus: filters.payment } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 300,
    include: { courier: { select: { id: true, name: true, phone: true } } },
  });
  const conversationIds = [...new Set(orders.filter((order) => order.paymentStatus === "UNPAID" && order.conversationId).map((order) => order.conversationId!))];
  const flagged = conversationIds.length
    ? new Set(
        (await prisma.conversation.findMany({ where: { id: { in: conversationIds }, organizationId, paymentCheckPending: true }, select: { id: true } })).map((conversation) => conversation.id),
      )
    : new Set<string>();
  const loyalty = await loyaltyStatuses(organizationId, orders.map((order) => order.contactJid ?? "")).catch(() => new Map());
  return orders.map((order) => ({
    ...order,
    loyalty: order.contactJid ? loyalty.get(order.contactJid) ?? null : null,
    proofReceived: order.paymentStatus === "UNPAID" && order.status !== "CANCELLED" && Boolean(order.conversationId && flagged.has(order.conversationId)),
  }));
}

/** Le propriétaire marque une commande payée (ou non payée). Efface le signalement « preuve de paiement à vérifier » quand plus rien n'est en attente. */
export async function updateOrderPayment(
  organizationId: string,
  orderId: string,
  input: { paymentStatus: "UNPAID" | "PAID"; paymentMethod?: string | undefined; paymentNote?: string | undefined },
) {
  const found = await prisma.order.findFirst({ where: { id: orderId, organizationId } });
  if (!found) throw new NotFoundError("Commande introuvable.");
  const paid = input.paymentStatus === "PAID";
  const order = await prisma.order.update({
    where: { id: orderId },
    data: {
      paymentStatus: input.paymentStatus,
      paidAt: paid ? (found.paidAt ?? new Date()) : null,
      paymentMethod: paid ? input.paymentMethod?.trim() || found.paymentMethod : null,
      paymentNote: paid ? input.paymentNote?.trim() || found.paymentNote : null,
    },
  });
  if (paid && order.conversationId) {
    const stillWaiting = await prisma.order.count({
      where: { organizationId, conversationId: order.conversationId, paymentStatus: "UNPAID", status: { not: "CANCELLED" } },
    });
    if (stillWaiting === 0) await setPaymentCheckPending(order.conversationId, false);
  }
  // Payée (pour la première fois) : le client reçoit son reçu, s'il ne l'a pas déjà eu à la livraison.
  const receiptSent = paid && found.paymentStatus !== "PAID" ? await sendOrderReceipt(organizationId, orderId, "paid") : false;
  return { ...order, receiptSent };
}

/** État des commandes d'un client, pour détecter les promesses non tenues de l'IA. */
export async function getContactOrderState(organizationId: string, contactJid: string, now = new Date()) {
  const [recent, openNew] = await Promise.all([
    prisma.order.count({
      where: { organizationId, contactJid, status: { not: "CANCELLED" }, createdAt: { gte: new Date(now.getTime() - 24 * 3600_000) } },
    }),
    prisma.order.count({ where: { organizationId, contactJid, status: "NEW" } }),
  ]);
  return { hasRecentOrder: recent > 0, hasOpenNewOrder: openNew > 0 };
}

export async function updateOrderStatus(organizationId: string, orderId: string, status: OrderStatusValue, courierId?: string | null) {
  return changeOrderStatus(organizationId, orderId, { status, courierId });
}

/** Section de prompt : présente seulement si les commandes sont activées ET le catalogue non vide. */
export async function loadOrderPrompt(
  organizationId: string,
  contactJid?: string,
  /** Simulateur de l'agent : commande « fictive » du testeur à la place de celle d'un vrai client. */
  override?: { latest: { items: Array<{ quantity: number; name: string }>; total: number | null } | null },
): Promise<string | null> {
  const settings = await prisma.orderSettings.findUnique({ where: { organizationId } });
  if (!settings?.enabled) return null;
  const products = await prisma.product.count({ where: { organizationId, active: true } });
  if (products === 0) return null;

  const latest = override
    ? override.latest && { ...override.latest, status: "NEW" as const, createdAt: new Date(), deliveryAddress: "" }
    : contactJid ? await findLatestOpenOrder(organizationId, contactJid) : null;
  const items = latest ? (latest.items as Array<{ quantity: number; name: string }>) : [];
  const current = latest
    ? `Commande en cours de CE client : ${items.map((item) => `${item.quantity} × ${item.name}`).join(", ")}${latest.total != null ? ` (total ${formatAmount(latest.total)})` : ""} — statut : ${STATUS_LABEL[latest.status as ContactOrder["status"]]}.`
    : "Commande en cours de CE client : aucune.";

  return `
PRISE DE COMMANDE (ACTIVÉE)

${current}

Tu peux enregistrer des commandes, uniquement pour les produits du catalogue ci-dessus.

Pour une commande, recueille naturellement, sans tout demander d'un coup :
- le ou les produits et la quantité de chacun ;
- le nom du client ;
- l'adresse ou le quartier de livraison ;
- un numéro de téléphone si le client en donne un autre que son WhatsApp.

Règles :
- Ne propose et n'enregistre jamais un produit absent du catalogue. Utilise l'identifiant exact (productId) du catalogue.
- Ne donne jamais un prix qui n'est pas dans le catalogue. Ne calcule pas de remise.
- Si le client donne un code promo, ajoute "promoCode":"…" dans "order", tel qu'il l'a écrit. Le serveur vérifie le code et calcule lui-même la réduction : n'annonce jamais une réduction ni un nouveau total toi-même, et n'invente jamais de code.
- Avant d'enregistrer, récapitule la commande (produits, quantités, adresse) et attends la confirmation claire du client.
- Quand le client a confirmé, renseigne le champ "order" : {"action":"create","items":[{"productId":"…","quantity":1}],"customerName":"…","address":"…","phone":"…","notes":"…"}. Le serveur vérifie et enregistre réellement la commande.
- N'affirme « commande enregistrée » que si tu renseignes "order" dans cette même réponse. Sans "order", la commande n'est PAS enregistrée.
- Si aucune commande n'est confirmée, laisse "order" à null.
- Pour annuler la commande du client : renseigne {"action":"cancel"} dans "order" (le serveur retrouve la commande, l'annule si elle n'est pas encore confirmée par l'entreprise et prévient le propriétaire). N'affirme « commande annulée » que si tu renseignes "order" avec cette action dans cette même réponse.
- Si le client a déjà une commande en cours (voir ci-dessus) et en veut une nouvelle, enregistre une NOUVELLE commande avec "create" ; ne modifie pas l'ancienne.
- L'état « Commande en cours » ci-dessus est la seule vérité : les anciens messages de la conversation ne font pas foi.
`.trim();
}

export interface OrderContext {
  organizationId: string;
  conversationId: string;
  contactJid: string;
  contactName?: string | null | undefined;
  contactPhone?: string | null | undefined;
}

/**
 * Simulation (testeur de l'agent) : ce que l'IA ferait avec cette commande, SANS rien enregistrer ni envoyer d'email.
 */
export async function previewAiOrder(
  request: OrderRequest,
  organizationId: string,
  simulatedLatest: { items: Array<{ quantity: number; name: string }>; total: number | null } | null,
) {
  if (request.action === "cancel") {
    const decision = decideOrderCancellation(simulatedLatest ? [{ id: "simulated", status: "NEW", createdAt: new Date() }] : []);
    return { decision, outcome: { ...describeOrderOutcome(decision), kind: decision.kind }, order: null as null | { items: Array<{ quantity: number; name: string }>; total: number | null; address: string } };
  }
  // Un article en rupture ne peut pas être commandé (le serveur le refuse même si l'IA s'y trompe).
  const catalog = await prisma.product.findMany({ where: { organizationId, active: true }, select: { id: true, name: true, price: true, outOfStock: true, stockQuantity: true } });
  let decision = decideOrder({ request, catalog, fallbackName: "Client test", fallbackPhone: null });
  if (decision.kind === "create" && request.promoCode) {
    // Simulation : le code est vérifié comme pour un vrai client, sans compter d'utilisation.
    const check = await checkPromo(organizationId, { code: request.promoCode, subtotal: decision.total });
    if (!check.ok) return { decision, outcome: { ...promoRefusalOutcome(check), kind: "promo_invalid" }, order: null };
    decision = { ...decision, total: check.total ?? decision.total, promo: { code: check.code, discount: check.discount } };
  }
  return {
    decision,
    outcome: { ...describeOrderOutcome(decision), kind: decision.kind },
    order: decision.kind === "create" ? { items: decision.items.map((line) => ({ quantity: line.quantity, name: line.name })), total: decision.total, address: decision.address } : null,
  };
}

/** Ne lève jamais : en cas d'erreur la réponse WhatsApp part quand même (retourne null). */
export async function applyAiOrder(
  request: OrderRequest,
  context: OrderContext,
  now = new Date(),
): Promise<ActionOutcome | null> {
  try {
    if (request.action === "cancel") {
      return await applyOrderCancellation(context);
    }
    // Un article en rupture ne peut pas être commandé (le serveur le refuse même si l'IA s'y trompe).
    const catalog = await prisma.product.findMany({
      where: { organizationId: context.organizationId, active: true },
      select: { id: true, name: true, price: true, outOfStock: true, stockQuantity: true },
    });
    let decision = decideOrder({
      request,
      catalog,
      fallbackName: context.contactName,
      fallbackPhone: context.contactPhone,
    });
    if (decision.kind !== "create") return { ...describeOrderOutcome(decision), kind: decision.kind };

    // Idempotence : la même commande répétée par l'IA ne crée pas de doublon.
    const signature = orderSignature(decision.items);
    const recent = await prisma.order.findMany({
      where: {
        organizationId: context.organizationId,
        contactJid: context.contactJid,
        status: { not: "CANCELLED" },
        createdAt: { gte: new Date(now.getTime() - 30 * 60_000) },
      },
      select: { items: true },
    });
    if (recent.some((order) => orderSignature(order.items as Array<{ productId: string; quantity: number }>) === signature)) {
      return { ...describeOrderOutcome({ kind: "already_created" }), kind: "already_created" };
    }

    // Code promo : vérifié puis compté AVANT d'enregistrer ; refusé, la commande attend la réponse du client.
    if (request.promoCode) {
      const check = await checkPromo(context.organizationId, { code: request.promoCode, subtotal: decision.total, contactJid: context.contactJid, now });
      if (!check.ok) return { ...promoRefusalOutcome(check), kind: "promo_invalid" };
      if (!(await consumePromo(context.organizationId, check.code, { enforceLimit: true }))) {
        return { ...promoRefusalOutcome({ ok: false, code: check.code, reason: "used_up" }), kind: "promo_invalid" };
      }
      decision = { ...decision, total: check.total ?? decision.total, promo: { code: check.code, discount: check.discount } };
    }

    const created = await prisma.order.create({
      data: {
        organizationId: context.organizationId,
        conversationId: context.conversationId,
        contactJid: context.contactJid,
        customerName: decision.customerName,
        customerPhone: decision.phone,
        deliveryAddress: decision.address,
        notes: decision.notes,
        items: decision.items as unknown as object,
        total: decision.total,
        promoCode: decision.promo?.code ?? null,
        discount: decision.promo?.discount ?? null,
        source: "AI",
      },
    });
    await takeStockForOrder(context.organizationId, created.id, decision.items);

    notifyNewOrder(context.organizationId, {
      customerName: decision.customerName,
      phone: decision.phone ?? context.contactPhone ?? null,
      items: decision.items,
      total: decision.total,
      address: decision.address,
      notes: decision.notes,
      tag: `order-${context.conversationId}`,
      promo: decision.promo,
      conversationId: context.conversationId,
    });
    return { ...describeOrderOutcome(decision), kind: "create" };
  } catch (error) {
    console.error(`❌ [orders:${context.organizationId}] Échec de l'enregistrement de la commande :`, error);
    return null;
  }
}

/** Prévient le propriétaire d'une nouvelle commande (email et notification sur le téléphone). Ne lève jamais. */
export function notifyNewOrder(organizationId: string, order: {
  customerName: string;
  phone: string | null;
  items: Array<{ quantity: number; name: string; unitPrice: string | null }>;
  total: number | null;
  address: string;
  notes: string | null;
  tag: string;
  /** « depuis la boutique en ligne » : précisé dans le titre de la notification. */
  origin?: string | undefined;
  promo?: { code: string; discount: number | null } | null | undefined;
  /** Conversation du client : s'il est confié à un employé, c'est lui qui est prévenu. */
  conversationId?: string | null | undefined;
}): void {
  const routing = { conversationId: order.conversationId };
  void notifyOrganizationAdmins(organizationId, (organizationName) =>
    buildOrderEmail({
      organizationName,
      prospect: { name: order.customerName, phone: order.phone },
      items: order.items,
      totalLabel: order.total !== null ? formatAmount(order.total) : null,
      address: order.address,
      notes: order.notes,
    }), routing);
  const orderTotal = order.total !== null ? ` · ${formatAmount(order.total)}` : "";
  notifyOwner(organizationId, {
    category: "orders",
    title: `🛍️ Nouvelle commande${order.origin ? ` ${order.origin}` : ""} de ${customerLabel(order.customerName, order.phone)}`,
    body: `${order.items.map((item) => `${item.quantity} × ${item.name}`).join(", ")}${orderTotal}${order.promo ? ` (code ${order.promo.code}${order.promo.discount !== null ? ` -${formatAmount(order.promo.discount)}` : ""})` : ""}. À confirmer.`,
    url: "#/commandes",
    tag: order.tag,
  }, routing);
}

async function applyOrderCancellation(context: OrderContext): Promise<ActionOutcome> {
  const orders = await prisma.order.findMany({
    where: { organizationId: context.organizationId, contactJid: context.contactJid },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, status: true, createdAt: true, items: true, total: true, promoCode: true },
  });
  const decision = decideOrderCancellation(orders);
  if (decision.kind === "cancel") {
    // Le statut peut avoir changé entre la lecture et l'écriture (le propriétaire confirme en même temps).
    const updated = await prisma.order.updateMany({
      where: { id: decision.orderId, organizationId: context.organizationId, status: "NEW" },
      data: { status: "CANCELLED" },
    });
    if (updated.count === 0) {
      return { ...describeOrderOutcome({ kind: "cancel_too_late", orderId: decision.orderId, status: "CONFIRMED" }), kind: "cancel_too_late" };
    }
    await releaseStockForOrder(context.organizationId, decision.orderId);
    await releasePromo(context.organizationId, orders.find((entry) => entry.id === decision.orderId)?.promoCode ?? null);
  }
  if (decision.kind === "cancel" || decision.kind === "cancel_too_late") {
    const order = orders.find((entry) => entry.id === decision.orderId);
    const items = (order?.items ?? []) as Array<{ quantity: number; name: string }>;
    void notifyOrganizationAdmins(context.organizationId, (organizationName) =>
      buildOrderCancellationEmail({
        organizationName,
        kind: decision.kind === "cancel" ? "cancelled" : "requested",
        prospect: { name: context.contactName, phone: context.contactPhone },
        items,
        totalLabel: order?.total != null ? formatAmount(order.total) : null,
      }),
      { conversationId: context.conversationId },
    );
    const who = customerLabel(context.contactName, context.contactPhone);
    notifyOwner(context.organizationId, {
      category: "orders",
      title: decision.kind === "cancel" ? `❌ Commande annulée par ${who}` : `⚠️ ${who} veut annuler sa commande`,
      body: decision.kind === "cancel"
        ? `${items.map((item) => `${item.quantity} × ${item.name}`).join(", ")} : la commande a été annulée.`
        : "La commande est déjà confirmée : répondez-lui pour décider ensemble.",
      url: "#/commandes",
      tag: `order-${context.conversationId}`,
    }, { conversationId: context.conversationId });
  }
  return { ...describeOrderOutcome(decision), kind: decision.kind };
}
