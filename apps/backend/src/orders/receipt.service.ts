import { prisma } from "../database/client.js";
import { sendDocumentToCustomer } from "../notifications/customer-message.js";
import { formatWhatsAppNumber } from "../shared/phone.js";
import { parsePrice } from "./order-logic.js";
import { buildReceiptPdf, receiptFileName, type ReceiptData, type ReceiptLine } from "./receipt-pdf.js";

/**
 * Reçu envoyé au client sur WhatsApp (PDF), automatiquement une seule fois : dès que la commande est marquée
 * payée ou livrée (réglage « Reçu automatique », activé par défaut). Le propriétaire peut aussi le renvoyer.
 */

export type ReceiptTrigger = "paid" | "delivered" | "manual";

const DEFAULT_TIMEZONE = "Africa/Douala";

function formatDate(date: Date, timezone: string, withTime: boolean): string {
  const options: Intl.DateTimeFormatOptions = withTime
    ? { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: timezone }
    : { day: "numeric", month: "long", year: "numeric", timeZone: timezone };
  try {
    const text = new Intl.DateTimeFormat("fr-FR", options).format(date);
    // Selon la version d'ICU : « 10 décembre 2026 à 14:05 » ou « 10 décembre 2026, 14:05 ».
    return withTime ? text.replace(/,? (?:à )?(\d{2}:\d{2})$/, " à $1") : text;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function linesOf(items: unknown): ReceiptLine[] {
  return (Array.isArray(items) ? items : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const line = entry as Record<string, unknown>;
    const quantity = typeof line.quantity === "number" ? line.quantity : 1;
    const unitPrice = typeof line.unitPrice === "string" ? line.unitPrice : null;
    // Les commandes saisies à la main n'ont pas toujours le montant de la ligne : on le déduit du prix unitaire.
    const unit = parsePrice(unitPrice);
    return [{
      quantity,
      name: typeof line.name === "string" ? line.name : "Article",
      unitPrice,
      lineTotal: typeof line.lineTotal === "number" ? line.lineTotal : unit === null ? null : unit * quantity,
    }];
  });
}

/** Numéro court du reçu : la référence de la boutique, sinon le début de l'identifiant de la commande. */
export function receiptNumber(order: { id: string; shopRef: string | null }): string {
  return order.shopRef ?? order.id.replace(/-/g, "").slice(0, 8).toUpperCase();
}

async function loadReceipt(organizationId: string, orderId: string, now: Date) {
  const order = await prisma.order.findFirst({ where: { id: orderId, organizationId } });
  if (!order) return null;
  const [organization, settings, account] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true, whatsappNumber: true } }),
    prisma.aiSettings.findUnique({ where: { organizationId }, select: { businessTimezone: true } }),
    prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { phoneNumber: true } }),
  ]);
  const timezone = settings?.businessTimezone || DEFAULT_TIMEZONE;
  const business = organization?.name ?? "Notre boutique";
  const businessDigits = (account?.phoneNumber ?? organization?.whatsappNumber ?? "").split(/[@:]/)[0]!.replace(/\D/g, "");
  const customerDigits = order.customerPhone?.replace(/\D/g, "") || (order.contactJid?.endsWith("@s.whatsapp.net") ? order.contactJid.split("@")[0]! : "");
  const paid = order.paymentStatus === "PAID";
  const paymentLine = paid
    ? `Payée le ${formatDate(order.paidAt ?? now, timezone, false)}${order.paymentMethod ? ` · ${order.paymentMethod}` : ""}`
    : order.status === "DELIVERED"
      ? `Livrée le ${formatDate(order.deliveredAt ?? now, timezone, false)} · paiement à la réception`
      : `Commande du ${formatDate(order.createdAt, timezone, false)} · paiement à régler`;
  const data: ReceiptData = {
    business,
    businessPhone: businessDigits ? formatWhatsAppNumber(businessDigits) : null,
    number: receiptNumber(order),
    issuedAt: formatDate(now, timezone, true),
    customer: { name: order.customerName, phone: customerDigits ? formatWhatsAppNumber(customerDigits) : null, address: order.deliveryAddress || null },
    lines: linesOf(order.items),
    total: order.total,
    promo: order.promoCode ? { code: order.promoCode, discount: order.discount } : null,
    paymentLine,
    paid,
  };
  return { order, data, fileName: receiptFileName(business, data.number) };
}

/** Le PDF du reçu (aperçu ou téléchargement depuis le tableau de bord). Null : commande introuvable. */
export async function renderOrderReceipt(organizationId: string, orderId: string, now = new Date()) {
  const receipt = await loadReceipt(organizationId, orderId, now);
  return receipt ? { pdf: buildReceiptPdf(receipt.data, now), fileName: receipt.fileName } : null;
}

/**
 * Envoie le reçu au client. Automatique (payée / livrée) : une seule fois et seulement si le réglage est actif ;
 * « manual » : le propriétaire le (r)envoie lui-même. Ne lève jamais ; vrai si le reçu est parti.
 */
export async function sendOrderReceipt(organizationId: string, orderId: string, trigger: ReceiptTrigger, now = new Date()): Promise<boolean> {
  try {
    if (trigger !== "manual") {
      const settings = await prisma.orderSettings.findUnique({ where: { organizationId }, select: { receipts: true } });
      if (settings?.receipts === false) return false;
      // Réservé avant l'envoi : deux déclencheurs simultanés (payée puis livrée) n'envoient qu'un reçu.
      const claimed = await prisma.order.updateMany({ where: { id: orderId, organizationId, receiptSentAt: null, status: { not: "CANCELLED" } }, data: { receiptSentAt: now } });
      if (claimed.count === 0) return false;
    }
    const receipt = await loadReceipt(organizationId, orderId, now);
    if (!receipt) return false;
    const sent = await sendDocumentToCustomer(
      receipt.order,
      { data: buildReceiptPdf(receipt.data, now), fileName: receipt.fileName, mimeType: "application/pdf", caption: `🧾 Votre reçu chez *${receipt.data.business}*. Merci pour votre confiance !` },
      `🧾 Reçu envoyé (PDF) : ${receipt.fileName}`,
      { kind: "order_receipt", orderId },
    );
    if (sent && trigger === "manual") await prisma.order.update({ where: { id: orderId }, data: { receiptSentAt: now } });
    if (!sent && trigger !== "manual") await prisma.order.updateMany({ where: { id: orderId, receiptSentAt: now }, data: { receiptSentAt: null } });
    return sent;
  } catch (error) {
    console.error(`❌ [receipts:${organizationId}] Reçu non envoyé pour la commande ${orderId} :`, error instanceof Error ? error.message : error);
    return false;
  }
}
