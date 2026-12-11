import { isRateLimited, recordFailure } from "../auth/rate-limit.js";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { decideOrder, formatAmount, orderSignature, type OrderLine } from "../orders/order-logic.js";
import { notifyNewOrder } from "../orders/orders.service.js";
import { takeStockForOrder } from "../products/stock.service.js";
import { promoLine } from "../promos/promo-logic.js";
import { consumePromo } from "../promos/promos.service.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";
import { publicShopUrl } from "./shop.service.js";
import { findShopRef } from "./shop-rules.js";

/**
 * Le client envoie sur WhatsApp le message prérempli par la boutique (« Commande B-XXXXXX … ») : on retrouve son
 * panier DANS l'entreprise qui reçoit le message, on le transforme en commande et on lui envoie un accusé de
 * réception. L'agent IA n'intervient pas sur ce message (la commande est déjà complète).
 */

const REF_ATTEMPTS = { count: 10, windowMs: 60 * 60_000 };
const DUPLICATE_WINDOW_MS = 30 * 60_000;

export interface ClaimContext {
  organizationId: string;
  instance: WhatsAppProvider;
  conversation: { id: string; aiEnabled: boolean; status: string };
  now?: Date | undefined;
}

function phoneFromJid(jid: string): string | null {
  return jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0] ?? null : null;
}

export function buildShopReceipt(ref: string, order: { items: OrderLine[]; total: number | null; deliveryAddress: string; promoCode?: string | null; discount?: number | null }): string {
  return [
    `✅ Commande ${ref} bien reçue, merci !`,
    ...order.items.map((line) => `• ${line.quantity} × ${line.name}`),
    ...(order.promoCode ? [promoLine({ code: order.promoCode, discount: order.discount ?? null })] : []),
    ...(order.total !== null ? [`Total : ${formatAmount(order.total)}`] : []),
    `📍 ${order.deliveryAddress}`,
    "Nous vous recontactons très vite pour confirmer la livraison.",
  ].join("\n");
}

async function reply(context: ClaimContext, jid: string, text: string, aiMeta: Record<string, unknown>): Promise<void> {
  // Agent en pause ou conversation reprise par un humain : la commande est enregistrée, mais personne ne répond à sa place.
  if (!context.conversation.aiEnabled || context.conversation.status !== "OPEN") return;
  try {
    await withConversationSendLock(context.conversation.id, async () => {
      await context.instance.sendMessage(jid, text);
      await recordOutboundMessage({ conversationId: context.conversation.id, text, author: "AI", aiMeta: aiMeta as object });
    });
  } catch (error) {
    console.error(`❌ [shop:${context.organizationId}] Réponse à la commande de la boutique non envoyée :`, error instanceof Error ? error.message : error);
  }
}

/** Vrai si le message était une commande de la boutique (traitée ici) ; faux : l'agent répond normalement. */
export async function tryClaimShopOrder(context: ClaimContext, message: IncomingWhatsAppMessage): Promise<boolean> {
  const ref = findShopRef(message.text);
  if (!ref) return false;
  const { organizationId } = context;
  const now = context.now ?? new Date();
  const attemptsKey = `shop-ref:${organizationId}:${message.fromJid}`;
  if (isRateLimited(attemptsKey, REF_ATTEMPTS.count, now.getTime())) return false;

  const cart = await prisma.shopCart.findUnique({ where: { organizationId_ref: { organizationId, ref } } });
  if (!cart) {
    recordFailure(attemptsKey, REF_ATTEMPTS.windowMs, now.getTime());
    return false;
  }
  const meta = { kind: "shop_order", ref };

  if (cart.usedAt) {
    // Le même client renvoie son message : sa commande existe déjà. Un autre numéro : ce n'est pas son panier.
    if (cart.contactJid !== message.fromJid) return false;
    await reply(context, message.fromJid, `✅ Votre commande ${ref} est déjà enregistrée. Nous vous recontactons très vite.`, { ...meta, actions: [{ type: "order", result: "already_created" }] });
    return true;
  }
  if (cart.expiresAt <= now) {
    const settings = await prisma.shopSettings.findUnique({ where: { organizationId }, select: { slug: true } });
    await reply(context, message.fromJid, `Ce panier (${ref}) a expiré. Refaites-le en 1 minute sur ${settings ? publicShopUrl(settings.slug) : "la boutique"}, ou dites-nous ici ce que vous voulez.`, { ...meta, expired: true });
    return true;
  }

  const claimed = await prisma.shopCart.updateMany({ where: { id: cart.id, usedAt: null }, data: { usedAt: now, contactJid: message.fromJid } });
  if (claimed.count === 0) {
    const current = await prisma.shopCart.findUnique({ where: { id: cart.id }, select: { contactJid: true } });
    if (current?.contactJid !== message.fromJid) return false;
    await reply(context, message.fromJid, `✅ Votre commande ${ref} est déjà enregistrée. Nous vous recontactons très vite.`, { ...meta, actions: [{ type: "order", result: "already_created" }] });
    return true;
  }

  const items = cart.items as unknown as OrderLine[];
  // Le catalogue a pu changer depuis le panier (article retiré ou en rupture) : on vérifie avant d'enregistrer.
  const catalog = await prisma.product.findMany({ where: { organizationId, active: true }, select: { id: true, name: true, price: true, outOfStock: true, stockQuantity: true } });
  const check = decideOrder({
    request: { action: "create", items: items.map((line) => ({ productId: line.productId, quantity: line.quantity })), customerName: cart.customerName, address: cart.deliveryAddress },
    catalog,
  });
  if (check.kind !== "create") {
    const what = check.kind === "out_of_stock"
      ? `${check.names.join(", ")} n'est plus en stock`
      : check.kind === "not_enough_stock"
        ? `il ne reste que ${check.lines.map((line) => `${line.available} × ${line.name}`).join(", ")}`
        : "un article n'est plus disponible";
    await reply(context, message.fromJid, `Merci pour votre commande ${ref} ! Malheureusement, ${what}. Un responsable vous répond ici pour trouver une solution.`, { ...meta, actions: [{ type: "order", result: check.kind }] });
    notifyNewOrder(organizationId, { conversationId: context.conversation.id, customerName: cart.customerName, phone: phoneFromJid(message.fromJid), items, total: cart.total, address: cart.deliveryAddress, notes: `Panier ${ref} NON enregistré : ${what}. Répondez au client.`, tag: `shop-${ref}`, origin: "(à vérifier) depuis la boutique" });
    return true;
  }

  // Même commande déjà passée il y a peu (double envoi, panier refait) : pas de doublon.
  const signature = orderSignature(items);
  const recent = await prisma.order.findMany({
    where: { organizationId, contactJid: message.fromJid, status: { not: "CANCELLED" }, createdAt: { gte: new Date(now.getTime() - DUPLICATE_WINDOW_MS) } },
    select: { id: true, items: true },
  });
  const duplicate = recent.find((order) => orderSignature(order.items as Array<{ productId: string; quantity: number }>) === signature);
  if (duplicate) {
    await prisma.shopCart.update({ where: { id: cart.id }, data: { orderId: duplicate.id } }).catch(() => undefined);
    await reply(context, message.fromJid, `✅ Cette commande est déjà enregistrée. Nous vous recontactons très vite.`, { ...meta, actions: [{ type: "order", result: "already_created" }] });
    return true;
  }

  const phone = phoneFromJid(message.fromJid);
  // Code promo du panier : promis au client, il est honoré ; un code « une fois par client » déjà utilisé est signalé au propriétaire.
  let notes = cart.notes;
  if (cart.promoCode) {
    const reused = await prisma.promoCode.findUnique({ where: { organizationId_code: { organizationId, code: cart.promoCode } }, select: { oncePerCustomer: true } });
    if (reused?.oncePerCustomer && (await prisma.order.count({ where: { organizationId, contactJid: message.fromJid, promoCode: cart.promoCode, status: { not: "CANCELLED" } } })) > 0) {
      notes = [notes, `⚠️ Le code ${cart.promoCode} avait déjà été utilisé par ce client.`].filter(Boolean).join(" ");
    }
    await consumePromo(organizationId, cart.promoCode, { enforceLimit: false }).catch(() => false);
  }
  const order = await prisma.order.create({
    data: {
      organizationId,
      conversationId: context.conversation.id,
      contactJid: message.fromJid,
      customerName: cart.customerName,
      customerPhone: phone,
      deliveryAddress: cart.deliveryAddress,
      notes,
      items: cart.items as object,
      total: cart.total,
      promoCode: cart.promoCode,
      discount: cart.discount,
      shopRef: ref,
      source: "AI",
    },
  });
  await prisma.shopCart.update({ where: { id: cart.id }, data: { orderId: order.id } });
  await takeStockForOrder(organizationId, order.id, items);
  console.log(`🛍️ [shop:${organizationId}] Commande de la boutique enregistrée (réf. ${ref}).`);
  const promo = cart.promoCode ? { code: cart.promoCode, discount: cart.discount } : null;
  notifyNewOrder(organizationId, { conversationId: context.conversation.id, customerName: cart.customerName, phone, items, total: cart.total, address: cart.deliveryAddress, notes, tag: `order-${context.conversation.id}`, origin: "depuis la boutique", promo });
  await reply(context, message.fromJid, buildShopReceipt(ref, { items, total: cart.total, deliveryAddress: cart.deliveryAddress, promoCode: cart.promoCode, discount: cart.discount }), { ...meta, actions: [{ type: "order", result: "create" }] });
  return true;
}

/** La conversation a une commande venue de la boutique : l'agent répond même en mode « publicités uniquement ». */
export async function conversationHasShopOrder(conversationId: string): Promise<boolean> {
  return (await prisma.order.count({ where: { conversationId, shopRef: { not: null } } })) > 0;
}
