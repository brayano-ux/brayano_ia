import { isGoodTimeToFollowUp, type BusinessHoursConfig } from "../ai/business-hours.js";
import { formatLocalDate, zonedTimeToUtc, type WorkingHours } from "../appointments/availability.js";
import { isReconnectCooldownActive } from "../broadcasts/broadcast-rules.js";
import { prisma } from "../database/client.js";
import { formatAmount } from "../orders/order-logic.js";
import { formatDay } from "../owner-control/notices.js";
import { refreshProductImageUrl } from "../products/products.service.js";
import { promoLabel, promoStatus } from "../promos/promo-logic.js";
import { AppError, NotFoundError, ValidationError } from "../shared/errors.js";
import { publicShopUrl } from "../shop/shop.service.js";
import { getWhatsAppAccountStatus, postWhatsAppStatusForOrg } from "../whatsapp/whatsapp.registry.js";
import type { WhatsAppStatusContent } from "../whatsapp/whatsapp.types.js";

/**
 * Statut WhatsApp automatique : dans beaucoup de pays d'Afrique, le statut est la vitrine que tous les clients
 * regardent. Quand le commerçant l'active, chaque nouveau produit (avec sa photo) et chaque nouveau code promo
 * y est publié tout seul, quelques minutes après son ajout (le temps d'ajouter la photo ou de corriger une faute).
 * Le commerçant peut aussi publier à la demande, depuis le tableau de bord ou par WhatsApp.
 *
 * Garde-fous : peu de statuts par jour, aux heures d'ouverture, montrés seulement aux contacts récents
 * qui n'ont pas dit STOP. Une publication prévue trop longtemps en attente est abandonnée (plus d'actualité).
 */
export const STATUS_LIMITS = {
  perDay: 5,
  audience: 500,
  productDelayMs: 10 * 60_000,
  promoDelayMs: 2 * 60_000,
  maxWaitMs: 24 * 3600_000,
  textMax: 700,
} as const;

export type StatusPostKind = "product" | "promo" | "manual";

export interface StatusDeps {
  now?: Date;
  isConnected: (organizationId: string) => boolean;
  /** Publie le statut et renvoie l'identifiant WhatsApp du message. */
  post: (organizationId: string, content: WhatsAppStatusContent, audience: string[]) => Promise<string>;
}

export const whatsappStatusDeps: StatusDeps = {
  isConnected: (organizationId) => getWhatsAppAccountStatus(organizationId) === "CONNECTED",
  post: (organizationId, content, audience) => postWhatsAppStatusForOrg(organizationId, content, audience),
};

let depsForTests: StatusDeps | null = null;
export function setStatusDepsForTests(deps: StatusDeps | null) {
  depsForTests = deps;
}
const currentDeps = () => depsForTests ?? whatsappStatusDeps;

const DEFAULT_SETTINGS = { enabled: false, newProducts: true, promos: true };

export async function getStatusSettings(organizationId: string) {
  const row = await prisma.statusSettings.findUnique({ where: { organizationId }, select: { enabled: true, newProducts: true, promos: true } });
  return row ?? { ...DEFAULT_SETTINGS };
}

export async function updateStatusSettings(organizationId: string, patch: { enabled?: boolean | undefined; newProducts?: boolean | undefined; promos?: boolean | undefined }) {
  const data = {
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.newProducts !== undefined ? { newProducts: patch.newProducts } : {}),
    ...(patch.promos !== undefined ? { promos: patch.promos } : {}),
  };
  const row = await prisma.statusSettings.upsert({
    where: { organizationId },
    update: data,
    create: { organizationId, ...DEFAULT_SETTINGS, ...data },
    select: { enabled: true, newProducts: true, promos: true },
  });
  // Statut automatique coupé : les publications prévues ne partent plus.
  if (patch.enabled === false) {
    await prisma.statusPost.updateMany({ where: { organizationId, state: "PENDING", kind: { in: ["product", "promo"] } }, data: { state: "SKIPPED", error: "Statut automatique désactivé." } });
  }
  return row;
}

function shorten(text: string | null | undefined, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).replace(/[\s,.;:!?-]+\S*$/, "")}…`;
}

export function buildProductStatusText(product: { name: string; price: string | null; description: string | null }, shopUrl: string | null): string {
  const lines = [`🆕 *Nouveau* : ${product.name}`];
  if (product.price) lines.push(`💰 ${product.price}`);
  const description = shorten(product.description, 160);
  if (description) lines.push(description);
  lines.push(shopUrl ? `👉 Répondez à ce statut pour commander, ou sur notre boutique : ${shopUrl}` : "👉 Répondez à ce statut pour commander.");
  return lines.join("\n");
}

export function buildPromoStatusText(
  promo: { code: string; percentOff: number | null; amountOff: number | null; minTotal: number | null; endsOn: string | null },
  shopUrl: string | null,
): string {
  const lines = [`🎁 *Code promo ${promo.code}* : ${promoLabel(promo)}${promo.minTotal ? ` dès ${formatAmount(promo.minTotal)} d'achat` : ""}`];
  if (promo.endsOn) lines.push(`⏳ Jusqu'au ${formatDay(promo.endsOn)} inclus`);
  lines.push(shopUrl
    ? `👉 Donnez ce code en commandant ici sur WhatsApp, ou saisissez-le sur notre boutique : ${shopUrl}`
    : "👉 Donnez ce code en commandant ici sur WhatsApp.");
  return lines.join("\n");
}

async function shopUrlOf(organizationId: string): Promise<string | null> {
  const shop = await prisma.shopSettings.findUnique({ where: { organizationId }, select: { enabled: true, slug: true } });
  return shop?.enabled ? publicShopUrl(shop.slug) : null;
}

/** Contacts récents qui verront le statut : pas ceux qui ont dit STOP, ni les groupes. */
async function statusAudience(organizationId: string): Promise<string[]> {
  const contacts = await prisma.contact.findMany({
    where: { organizationId, optedOut: false, OR: [{ whatsappJid: { endsWith: "@s.whatsapp.net" } }, { whatsappJid: { endsWith: "@lid" } }] },
    orderBy: { updatedAt: "desc" },
    take: STATUS_LIMITS.audience,
    select: { whatsappJid: true },
  });
  return contacts.map((contact) => contact.whatsappJid);
}

function localMidnight(now: Date, timezone: string): Date {
  return zonedTimeToUtc(formatLocalDate(now, timezone), "00:00", timezone) ?? new Date(now.getTime() - 24 * 3600_000);
}

async function aiTimezone(organizationId: string) {
  const ai = await prisma.aiSettings.findUnique({
    where: { organizationId },
    select: { businessHoursEnabled: true, businessHours: true, businessTimezone: true, closedMessage: true },
  });
  const timezone = ai?.businessTimezone || "Africa/Douala";
  const hours: BusinessHoursConfig | null = ai
    ? { enabled: ai.businessHoursEnabled, timezone, hours: (ai.businessHours && typeof ai.businessHours === "object" ? ai.businessHours : {}) as WorkingHours, closedMessage: ai.closedMessage }
    : null;
  return { timezone, hours };
}

export async function countStatusPostsToday(organizationId: string, now: Date): Promise<number> {
  const { timezone } = await aiTimezone(organizationId);
  return prisma.statusPost.count({ where: { organizationId, state: "SENT", sentAt: { gte: localMidnight(now, timezone) } } });
}

/** Nouveau produit : publié sur le statut dans quelques minutes, si le commerçant l'a activé. Renvoie vrai si c'est prévu. */
export async function queueProductStatus(organizationId: string, productId: string, now = new Date()): Promise<boolean> {
  const settings = await getStatusSettings(organizationId);
  if (!settings.enabled || !settings.newProducts) return false;
  if (await prisma.statusPost.count({ where: { organizationId, productId, state: { in: ["PENDING", "SENT"] } } })) return false;
  await prisma.statusPost.create({
    data: { organizationId, kind: "product", productId, text: "", scheduledAt: new Date(now.getTime() + STATUS_LIMITS.productDelayMs) },
  });
  return true;
}

/** Nouveau code promo : publié sur le statut dans quelques minutes, si le commerçant l'a activé. */
export async function queuePromoStatus(organizationId: string, promoCodeId: string, now = new Date()): Promise<boolean> {
  const settings = await getStatusSettings(organizationId);
  if (!settings.enabled || !settings.promos) return false;
  if (await prisma.statusPost.count({ where: { organizationId, promoCodeId, state: { in: ["PENDING", "SENT"] } } })) return false;
  await prisma.statusPost.create({
    data: { organizationId, kind: "promo", promoCodeId, text: "", scheduledAt: new Date(now.getTime() + STATUS_LIMITS.promoDelayMs) },
  });
  return true;
}

type Built = { ok: true; content: WhatsAppStatusContent } | { ok: false; reason: string };

/** Contenu à publier, recalculé au dernier moment (le produit ou le code a pu changer, ou disparaître). */
async function buildContent(post: { organizationId: string; kind: string; productId: string | null; promoCodeId: string | null; text: string; imageUrl: string | null }, now: Date): Promise<Built> {
  const { organizationId } = post;
  if (post.kind === "product" && post.productId) {
    const product = await prisma.product.findFirst({
      where: { id: post.productId, organizationId },
      select: { name: true, price: true, description: true, imageUrl: true, active: true, outOfStock: true },
    });
    if (!product || !product.active) return { ok: false, reason: "Produit retiré du catalogue." };
    if (product.outOfStock) return { ok: false, reason: "Produit en rupture de stock." };
    const text = post.text.trim() || buildProductStatusText(product, await shopUrlOf(organizationId));
    return { ok: true, content: { text, imageUrl: refreshProductImageUrl(organizationId, product.imageUrl) } };
  }
  if (post.kind === "promo" && post.promoCodeId) {
    const promo = await prisma.promoCode.findFirst({ where: { id: post.promoCodeId, organizationId } });
    if (!promo) return { ok: false, reason: "Code promo supprimé." };
    const { timezone } = await aiTimezone(organizationId);
    if (promoStatus(promo, formatLocalDate(now, timezone)) !== "active") return { ok: false, reason: "Code promo arrêté ou terminé." };
    return { ok: true, content: { text: buildPromoStatusText(promo, await shopUrlOf(organizationId)) } };
  }
  if (!post.text.trim()) return { ok: false, reason: "Statut vide." };
  return { ok: true, content: { text: post.text.trim(), imageUrl: post.imageUrl } };
}

async function publish(postId: string, organizationId: string, content: WhatsAppStatusContent, deps: StatusDeps, now: Date) {
  const audience = await statusAudience(organizationId);
  if (!audience.length) {
    await prisma.statusPost.update({ where: { id: postId }, data: { state: "SKIPPED", error: "Aucun contact pour voir le statut." } });
    return { ok: false as const, reason: "Aucun client ne vous a encore écrit : personne ne verrait ce statut." };
  }
  try {
    const messageId = await deps.post(organizationId, content, audience);
    const post = await prisma.statusPost.update({
      where: { id: postId },
      data: { state: "SENT", sentAt: now, audience: audience.length, text: content.text, imageUrl: content.imageUrl ?? null, messageId: messageId || null, error: null },
    });
    return { ok: true as const, post };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.statusPost.update({ where: { id: postId }, data: { state: "FAILED", error: message.slice(0, 300) } });
    return { ok: false as const, reason: "La publication a échoué. Vérifiez que votre WhatsApp est connecté, puis réessayez." };
  }
}

/**
 * Publication à la demande (tableau de bord ou commande WhatsApp) : un texte, ou un produit (photo + texte),
 * ou les deux (le texte remplace celui proposé pour le produit). Part tout de suite, dans la limite du jour.
 */
export async function postStatusNow(organizationId: string, input: { text?: string | null | undefined; productId?: string | null | undefined }, now = new Date()) {
  const deps = currentDeps();
  const text = (input.text ?? "").trim();
  if (text.length > STATUS_LIMITS.textMax) throw new ValidationError(`Le statut est trop long (${STATUS_LIMITS.textMax} caractères au maximum).`);
  if (!text && !input.productId) throw new ValidationError("Écrivez un texte ou choisissez un produit à publier.");
  if (!deps.isConnected(organizationId)) throw new ValidationError("Connectez d'abord votre WhatsApp (page « WhatsApp ») pour publier un statut.");
  if ((await countStatusPostsToday(organizationId, now)) >= STATUS_LIMITS.perDay) {
    throw new ValidationError(`Vous avez déjà publié ${STATUS_LIMITS.perDay} statuts aujourd'hui : c'est le maximum, pour ne pas lasser vos clients. Réessayez demain.`);
  }
  if (input.productId) {
    const exists = await prisma.product.count({ where: { id: input.productId, organizationId } });
    if (!exists) throw new NotFoundError("Produit introuvable.");
  }
  const post = await prisma.statusPost.create({
    data: { organizationId, kind: input.productId ? "product" : "manual", productId: input.productId ?? null, text, scheduledAt: now },
  });
  const built = await buildContent(post, now);
  if (!built.ok) {
    await prisma.statusPost.update({ where: { id: post.id }, data: { state: "SKIPPED", error: built.reason } });
    throw new ValidationError(built.reason);
  }
  const result = await publish(post.id, organizationId, built.content, deps, now);
  if (!result.ok) throw new AppError(result.reason, 503, "STATUS_NOT_POSTED");
  return result.post;
}

export async function listStatusPosts(organizationId: string) {
  const posts = await prisma.statusPost.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, kind: true, productId: true, promoCodeId: true, text: true, imageUrl: true, state: true, scheduledAt: true, sentAt: true, audience: true, error: true, createdAt: true },
  });
  const productIds = [...new Set(posts.flatMap((post) => (post.productId ? [post.productId] : [])))];
  const promoIds = [...new Set(posts.flatMap((post) => (post.promoCodeId ? [post.promoCodeId] : [])))];
  const [products, promos] = await Promise.all([
    productIds.length ? prisma.product.findMany({ where: { id: { in: productIds }, organizationId }, select: { id: true, name: true } }) : [],
    promoIds.length ? prisma.promoCode.findMany({ where: { id: { in: promoIds }, organizationId }, select: { id: true, code: true } }) : [],
  ]);
  const productNames = new Map(products.map((product) => [product.id, product.name]));
  const promoCodes = new Map(promos.map((promo) => [promo.id, promo.code]));
  return posts.map((post) => ({
    ...post,
    productName: post.productId ? productNames.get(post.productId) ?? null : null,
    promoCode: post.promoCodeId ? promoCodes.get(post.promoCodeId) ?? null : null,
    imageUrl: post.imageUrl ? refreshProductImageUrl(organizationId, post.imageUrl) : null,
  }));
}

/** Annule une publication prévue (pas encore partie). */
export async function cancelStatusPost(organizationId: string, postId: string) {
  const { count } = await prisma.statusPost.updateMany({ where: { id: postId, organizationId, state: "PENDING" }, data: { state: "SKIPPED", error: "Annulé par vous." } });
  if (!count) throw new NotFoundError("Cette publication n'est plus prévue.");
}

/**
 * Publie les statuts prévus arrivés à échéance : un par entreprise et par passage, aux heures d'ouverture,
 * dans la limite du jour. Ne lève jamais. Renvoie le nombre de statuts publiés.
 */
export async function runStatusPosts(deps: StatusDeps = currentDeps()): Promise<number> {
  const now = deps.now ?? new Date();
  let posted = 0;
  // Trop ancien : la nouveauté n'en est plus une.
  await prisma.statusPost.updateMany({
    where: { state: "PENDING", scheduledAt: { lt: new Date(now.getTime() - STATUS_LIMITS.maxWaitMs) } },
    data: { state: "SKIPPED", error: "Pas pu être publié à temps (WhatsApp déconnecté ou limite du jour atteinte)." },
  });
  const due = await prisma.statusPost.findMany({
    where: { state: "PENDING", scheduledAt: { lte: now }, organization: { platformSuspended: false } },
    orderBy: { scheduledAt: "asc" },
    select: { id: true, organizationId: true, kind: true, productId: true, promoCodeId: true, text: true, imageUrl: true },
  });
  const seen = new Set<string>();
  for (const post of due) {
    const { organizationId } = post;
    if (seen.has(organizationId)) continue;
    seen.add(organizationId);
    try {
      const settings = await getStatusSettings(organizationId);
      if (!settings.enabled) {
        await prisma.statusPost.update({ where: { id: post.id }, data: { state: "SKIPPED", error: "Statut automatique désactivé." } });
        continue;
      }
      if (!deps.isConnected(organizationId)) continue;
      const account = await prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { lastConnectedAt: true } });
      if (isReconnectCooldownActive(account?.lastConnectedAt ?? null, now)) continue;
      const { timezone, hours } = await aiTimezone(organizationId);
      if (!isGoodTimeToFollowUp(hours, now, timezone)) continue;
      if ((await countStatusPostsToday(organizationId, now)) >= STATUS_LIMITS.perDay) continue;

      const built = await buildContent(post, now);
      if (!built.ok) {
        await prisma.statusPost.update({ where: { id: post.id }, data: { state: "SKIPPED", error: built.reason } });
        continue;
      }
      const result = await publish(post.id, organizationId, built.content, deps, now);
      if (result.ok) posted += 1;
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Publication du statut WhatsApp impossible :`, error);
    }
  }
  return posted;
}
