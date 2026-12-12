import { env } from "../config/env.js";
import { prisma } from "../database/client.js";
import { AppError, NotFoundError, ValidationError } from "../shared/errors.js";
import { cleanVisitorText, slugify, slugProblem, waNumber } from "./shop-rules.js";

/**
 * Réglages de la boutique en ligne (tableau de bord) et ce que la page publique a besoin de savoir.
 */

export const SHOP_TEXT_LIMITS = { description: 300, deliveryInfo: 300 };

export function shopBaseUrl(): string {
  return (env.SHOP_BASE_URL || `${env.APP_URL.replace(/\/$/, "")}/boutique`).replace(/\/$/, "");
}

export function publicShopUrl(slug: string): string {
  return `${shopBaseUrl()}/${slug}`;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "P2002");
}

const slugTaken = () => new AppError("Cette adresse est déjà prise par une autre boutique. Choisissez-en une autre.", 409, "SLUG_TAKEN");

/** Première adresse libre construite à partir du nom de l'entreprise (« boutique-awa », « boutique-awa-2 »…). */
async function suggestSlug(organizationId: string): Promise<string> {
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  if (!organization) throw new NotFoundError("Entreprise introuvable.");
  let base = slugify(organization.name);
  if (slugProblem(base)) base = slugify(`boutique-${organization.name}`);
  if (slugProblem(base)) base = `boutique-${organizationId.slice(0, 8)}`;
  for (let index = 1; index < 50; index += 1) {
    const candidate = index === 1 ? base : `${base.slice(0, 36)}-${index}`;
    if (!(await prisma.shopSettings.findUnique({ where: { slug: candidate }, select: { id: true } }))) return candidate;
  }
  return `${base.slice(0, 31)}-${organizationId.slice(0, 8)}`;
}

export async function getShopSettings(organizationId: string) {
  const existing = await prisma.shopSettings.findUnique({ where: { organizationId } });
  if (existing) return existing;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.shopSettings.create({ data: { organizationId, slug: await suggestSlug(organizationId) } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await prisma.shopSettings.findUnique({ where: { organizationId } });
      if (raced) return raced;
    }
  }
  throw slugTaken();
}

/**
 * Numéro qui reçoit les commandes : celui du WhatsApp relié. `connected` faux : le lien wa.me fonctionne peut-être,
 * mais aucune session ne lira le message, donc aucune commande ne s'enregistrera toute seule.
 */
export async function resolveShopNumber(organizationId: string): Promise<{ phone: string | null; connected: boolean }> {
  const accounts = await prisma.whatsAppAccount.findMany({
    where: { organizationId, phoneNumber: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { phoneNumber: true, status: true },
  });
  const connected = accounts.find((account) => account.status === "CONNECTED" && waNumber(account.phoneNumber));
  const any = connected ?? accounts.find((account) => waNumber(account.phoneNumber));
  return { phone: waNumber(any?.phoneNumber), connected: Boolean(connected) };
}

export async function getShopOverview(organizationId: string, now = new Date()) {
  const settings = await getShopSettings(organizationId);
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [number, products, carts, orders] = await Promise.all([
    resolveShopNumber(organizationId),
    prisma.product.count({ where: { organizationId, active: true } }),
    prisma.shopCart.count({ where: { organizationId, createdAt: { gte: since } } }),
    prisma.order.count({ where: { organizationId, shopRef: { not: null }, createdAt: { gte: since } } }),
  ]);
  return {
    settings,
    url: publicShopUrl(settings.slug),
    number,
    activeProducts: products,
    stats30d: { carts, orders },
  };
}

export async function updateShopSettings(organizationId: string, input: {
  enabled?: boolean | undefined;
  slug?: string | undefined;
  description?: string | null | undefined;
  deliveryInfo?: string | null | undefined;
}) {
  const current = await getShopSettings(organizationId);
  const data: { enabled?: boolean; slug?: string; description?: string | null; deliveryInfo?: string | null } = {};
  if (input.slug !== undefined) {
    const slug = input.slug.trim().toLowerCase();
    const problem = slugProblem(slug);
    if (problem) throw new ValidationError(problem);
    data.slug = slug;
  }
  if (input.description !== undefined) data.description = cleanVisitorText(input.description ?? "", SHOP_TEXT_LIMITS.description) || null;
  if (input.deliveryInfo !== undefined) data.deliveryInfo = cleanVisitorText(input.deliveryInfo ?? "", SHOP_TEXT_LIMITS.deliveryInfo) || null;
  if (input.enabled !== undefined) data.enabled = input.enabled;
  if (data.enabled && !current.enabled) {
    const products = await prisma.product.count({ where: { organizationId, active: true } });
    if (!products) throw new ValidationError("Ajoutez au moins un produit dans « Produits » avant d'ouvrir la boutique.");
  }
  try {
    await prisma.shopSettings.update({ where: { organizationId }, data });
  } catch (error) {
    if (isUniqueViolation(error)) throw slugTaken();
    throw error;
  }
  return getShopOverview(organizationId);
}

/** Consigne pour l'agent : le lien de la boutique ouverte, à partager quand il aide vraiment le client. */
export async function loadShopPromptSection(organizationId: string): Promise<string | null> {
  const settings = await prisma.shopSettings.findUnique({ where: { organizationId }, select: { enabled: true, slug: true } });
  if (!settings?.enabled) return null;
  return `BOUTIQUE EN LIGNE : ${publicShopUrl(settings.slug)}
Partage ce lien quand le client veut voir tout le catalogue, comparer les articles ou commander plusieurs articles :
il choisit, puis WhatsApp s'ouvre avec sa commande déjà écrite. Ne l'envoie pas à chaque message.`;
}

/** Boutique ouverte pour une adresse publique, avec ses articles visibles. Null : introuvable ou fermée. */
export async function loadPublicShop(slug: string) {
  if (slugProblem(slug)) return null;
  const settings = await prisma.shopSettings.findUnique({
    where: { slug },
    include: { organization: { select: { id: true, name: true } } },
  });
  if (!settings?.enabled) return null;
  const [products, number] = await Promise.all([
    prisma.product.findMany({
      where: { organizationId: settings.organizationId, active: true },
      orderBy: [{ outOfStock: "asc" }, { createdAt: "desc" }],
      take: 200,
      select: { id: true, name: true, description: true, category: true, price: true, imageUrl: true, outOfStock: true, stockQuantity: true, lowStockAlert: true },
    }),
    resolveShopNumber(settings.organizationId),
  ]);
  return { settings, organizationName: settings.organization.name, products, number };
}
