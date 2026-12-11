import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { notifyOwner } from "../owner-control/owner-alerts.js";
import { customerLabel } from "../notifications/push.service.js";
import { NotFoundError } from "../shared/errors.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";

/**
 * Avis clients : après la livraison, le client est invité à noter sa commande de 1 à 5. Sa réponse (« 5 », « 4 très
 * bien », « ⭐⭐⭐⭐ ») est reconnue par le serveur, sans l'IA, puis affichée sur la boutique en ligne
 * (le commerçant peut masquer un avis). Une note basse prévient tout de suite le commerçant.
 */

/** Une note reçue jusqu'à 3 jours après la demande. */
export const REVIEW_WINDOW_MS = 3 * 24 * 3600_000;

export const REVIEW_REQUEST_LINE = "⭐ Comment s'est passée votre commande ? Répondez simplement par une note de 1 à 5 (5 = excellent).";

/** Lit une note dans la réponse du client. Null si le message n'est pas une note. */
export function parseRating(text: string): { rating: number; comment: string | null } | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 600) return null;
  const stars = /^([⭐★🌟]\s*){1,5}/u.exec(clean);
  if (stars) {
    const rating = [...stars[0].replace(/\s/g, "")].length;
    const rest = clean.slice(stars[0].length).replace(/^[\s,.!:;-]+/, "").trim();
    return { rating, comment: rest || null };
  }
  const match = /^([1-5])(?:\s*(?:\/|sur)\s*5)?(?:\s*(?:⭐|★|étoiles?|etoiles?|stars?))?(?=$|[\s,.!:;-])/iu.exec(clean);
  if (!match) return null;
  const rest = clean.slice(match[0].length).replace(/^[\s,.!:;-]+/, "").trim();
  // « 2 robes rouges » n'est pas une note : un chiffre suivi d'un mot commun d'achat est ignoré.
  if (rest && /^(?:robes?|articles?|pi[eè]ces?|paires?|kg|litres?|x\b|fois|jours?|semaines?|heures?|h\b|mille|000)/i.test(rest)) return null;
  return { rating: Number(match[1]), comment: rest ? rest.slice(0, 500) : null };
}

export function thanksText(rating: number): string {
  if (rating >= 4) return `Merci beaucoup pour votre note ${"⭐".repeat(rating)} ! 🙏 À très bientôt.`;
  return "Merci pour votre retour. Nous sommes désolés que tout n'ait pas été parfait : le responsable va vous recontacter.";
}

/** Commande livrée de ce client qui attend encore sa note. */
async function pendingReviewOrder(organizationId: string, contactJid: string, now: Date) {
  return prisma.order.findFirst({
    where: {
      organizationId,
      contactJid,
      status: "DELIVERED",
      reviewRequestedAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_MS) },
      review: { is: null },
    },
    orderBy: { reviewRequestedAt: "desc" },
    select: { id: true, customerName: true, customerPhone: true },
  });
}

/**
 * Message entrant : si le client répond à une demande de note, on enregistre l'avis et on le remercie.
 * Renvoie vrai si le message a été traité ici (l'agent ne répond pas en plus).
 */
export async function tryRecordReview(
  context: { organizationId: string; instance: WhatsAppProvider; conversation: { id: string } },
  message: IncomingWhatsAppMessage,
  now = new Date(),
): Promise<boolean> {
  const parsed = parseRating(message.text);
  if (!parsed) return false;
  const { organizationId, instance, conversation } = context;
  const order = await pendingReviewOrder(organizationId, message.fromJid, now);
  if (!order) return false;
  try {
    await prisma.review.create({
      data: { organizationId, orderId: order.id, contactJid: message.fromJid, customerName: order.customerName, rating: parsed.rating, comment: parsed.comment },
    });
  } catch {
    return false; // déjà noté (deux messages en même temps)
  }
  const text = thanksText(parsed.rating);
  await withConversationSendLock(conversation.id, async () => {
    await instance.sendMessage(message.fromJid, text);
    await recordOutboundMessage({ conversationId: conversation.id, text, author: "AI", aiMeta: { kind: "review_thanks" } });
  }).catch((error) => console.error(`❌ [org:${organizationId}] Remerciement d'avis non envoyé :`, error));
  if (parsed.rating <= 3) {
    notifyOwner(organizationId, {
      category: "orders",
      title: `⚠️ Note ${parsed.rating}/5 de ${customerLabel(order.customerName, order.customerPhone)}`,
      body: parsed.comment ? `« ${parsed.comment.slice(0, 140)} » — recontactez ce client.` : "Recontactez ce client pour comprendre ce qui n'a pas plu.",
      url: "#/boutique",
      tag: `review-${order.id}`,
    });
  }
  return true;
}

// ------------------------------------------------------------------ tableau de bord et boutique

export async function listReviews(organizationId: string) {
  const reviews = await prisma.review.findMany({ where: { organizationId }, orderBy: { createdAt: "desc" }, take: 200 });
  const all = await prisma.review.aggregate({ where: { organizationId }, _avg: { rating: true }, _count: { _all: true } });
  return { reviews, average: all._avg.rating, count: all._count._all };
}

export async function setReviewHidden(organizationId: string, reviewId: string, hidden: boolean) {
  const { count } = await prisma.review.updateMany({ where: { id: reviewId, organizationId }, data: { hidden } });
  if (!count) throw new NotFoundError("Avis introuvable.");
}

export interface PublicReviews {
  average: number;
  count: number;
  latest: Array<{ name: string; rating: number; comment: string | null; createdAt: Date }>;
}

/** Ce que la boutique affiche : moyenne des avis visibles et les derniers commentaires (prénom seulement). */
export async function publicReviews(organizationId: string): Promise<PublicReviews | null> {
  const where = { organizationId, hidden: false };
  const stats = await prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } });
  if (!stats._count._all) return null;
  const latest = await prisma.review.findMany({ where: { ...where, comment: { not: null } }, orderBy: { createdAt: "desc" }, take: 6 });
  return {
    average: Math.round((stats._avg.rating ?? 0) * 10) / 10,
    count: stats._count._all,
    latest: latest.map((review) => ({ name: review.customerName.trim().split(/\s+/)[0] ?? "Client", rating: review.rating, comment: review.comment, createdAt: review.createdAt })),
  };
}
