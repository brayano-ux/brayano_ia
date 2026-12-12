import { prisma } from "../database/client.js";
import { AppError, ValidationError } from "../shared/errors.js";
import { decideOrder, formatAmount, type CatalogProduct, type OrderLine } from "../orders/order-logic.js";
import { describePromoRefusal } from "../promos/promo-logic.js";
import { checkPromo } from "../promos/promos.service.js";
import { cleanVisitorText, cutText, generateShopRef, generateViewToken, waLink } from "./shop-rules.js";

/**
 * Panier de la boutique en ligne. Le serveur le vérifie avec les mêmes règles que les commandes de l'agent
 * (decideOrder : articles du catalogue seulement, ruptures refusées, nom et adresse obligatoires), puis le fige
 * avec les prix affichés. Il ne devient une commande que lorsque le client envoie sa référence sur WhatsApp.
 */

export const CART_LIMITS = {
  lines: 30,
  perArticle: 99,
  /** Au-delà, une erreur de prix est plus probable qu'une vraie commande (et la colonne est un entier 32 bits). */
  maxTotal: 1_000_000_000,
  ttlMs: 48 * 3_600_000,
  openPerShop: 1_000,
  /** Les paniers jamais envoyés sont gardés 30 jours (statistiques « paniers préparés »), puis supprimés. */
  keepMs: 30 * 86_400_000,
  name: 80,
  address: 200,
  notes: 300,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CartBody {
  items?: unknown;
  name?: unknown;
  address?: unknown;
  notes?: unknown;
  /** Code promo saisi par le visiteur (facultatif). */
  promo?: unknown;
  /** Champ piège invisible : rempli seulement par un robot. */
  website?: unknown;
}

/** Quantités par article : doublons fusionnés (identifiant exact), plafonnées, lignes vides ignorées. */
export function readCartItems(raw: unknown): Array<{ productId: string; quantity: number }> {
  if (!Array.isArray(raw)) return [];
  const quantities = new Map<string, number>();
  for (const entry of raw.slice(0, 200)) {
    if (!entry || typeof entry !== "object") continue;
    const productId = String((entry as { productId?: unknown }).productId ?? "").toLowerCase();
    const quantity = Math.floor(Number((entry as { quantity?: unknown }).quantity));
    if (!UUID.test(productId) || !Number.isFinite(quantity) || quantity < 1) continue;
    quantities.set(productId, Math.min(CART_LIMITS.perArticle, (quantities.get(productId) ?? 0) + quantity));
  }
  return [...quantities.entries()].slice(0, CART_LIMITS.lines).map(([productId, quantity]) => ({ productId, quantity }));
}

/** Message prérempli que le client envoie sur WhatsApp : la référence d'abord (c'est elle que le serveur lit). */
export function buildCartMessage(cart: { ref: string; items: OrderLine[]; total: number | null; customerName: string; deliveryAddress: string; promoCode?: string | null; discount?: number | null }): string {
  const lines = cart.items.map((line) => `• ${line.quantity} × ${cutText(line.name, 40)}`);
  return [
    `Commande ${cart.ref}`,
    ...lines,
    ...(cart.promoCode ? [`Code promo ${cart.promoCode}${cart.discount != null ? ` : -${formatAmount(cart.discount)}` : ""}`] : []),
    ...(cart.total !== null ? [`Total : ${formatAmount(cart.total)}`] : []),
    `Livraison : ${cutText(cart.deliveryAddress, 80)}`,
    `Nom : ${cutText(cart.customerName, 40)}`,
  ].join("\n");
}

export function cartWhatsAppLink(phone: string, cart: Parameters<typeof buildCartMessage>[0]): string {
  return waLink(phone, buildCartMessage(cart));
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "P2002");
}

/** Crée le panier, ou lève une erreur lisible pour le visiteur (ValidationError) ou un refus de charge (429). */
export async function createShopCart(organizationId: string, catalog: CatalogProduct[], body: CartBody, now = new Date()) {
  if (cleanVisitorText(body.website, 10)) throw new ValidationError("Envoi refusé.");
  const items = readCartItems(body.items);
  if (!items.length) throw new ValidationError("Choisissez au moins un article (appuyez sur +).");
  const customerName = cleanVisitorText(body.name, CART_LIMITS.name);
  const address = cleanVisitorText(body.address, CART_LIMITS.address);
  const notes = cleanVisitorText(body.notes, CART_LIMITS.notes) || undefined;

  const decision = decideOrder({ request: { action: "create", items, customerName, address, notes }, catalog });
  if (decision.kind === "unknown_product") throw new ValidationError("Un article n'est plus disponible. Actualisez la page puis refaites votre panier.");
  if (decision.kind === "out_of_stock") throw new ValidationError(`Plus en stock : ${decision.names.join(", ")}. Retirez-le de votre panier.`);
  if (decision.kind === "not_enough_stock") throw new ValidationError(`Il ne reste que ${decision.lines.map((line) => `${line.available} × ${line.name}`).join(", ")}. Réduisez la quantité.`);
  if (decision.kind === "missing") {
    throw new ValidationError(decision.fields.includes("customerName") && decision.fields.includes("address")
      ? "Indiquez votre nom et votre quartier de livraison."
      : decision.fields.includes("address") ? "Indiquez votre quartier ou adresse de livraison." : "Indiquez votre nom.");
  }
  if (decision.kind !== "create") throw new ValidationError("Panier invalide.");
  if (decision.total !== null && decision.total > CART_LIMITS.maxTotal) throw new ValidationError("Le total de ce panier est trop élevé. Contactez directement la boutique sur WhatsApp.");

  // Code promo : vérifié maintenant (le visiteur voit tout de suite s'il est refusé), compté quand la commande arrive.
  const promoText = cleanVisitorText(body.promo, 30);
  let promo: { code: string; discount: number | null; total: number | null } | null = null;
  if (promoText) {
    const check = await checkPromo(organizationId, { code: promoText, subtotal: decision.total, now });
    if (!check.ok) throw new ValidationError(describePromoRefusal(check).fr);
    promo = check;
  }

  const open = await prisma.shopCart.count({ where: { organizationId, usedAt: null, expiresAt: { gt: now } } });
  if (open >= CART_LIMITS.openPerShop) throw new AppError("Trop de paniers en attente sur cette boutique. Réessayez plus tard.", 429, "RATE_LIMITED");

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await prisma.shopCart.create({
        data: {
          organizationId,
          ref: generateShopRef(),
          viewToken: generateViewToken(),
          items: decision.items as unknown as object,
          total: promo ? promo.total ?? decision.total : decision.total,
          promoCode: promo?.code ?? null,
          discount: promo?.discount ?? null,
          customerName: decision.customerName,
          deliveryAddress: decision.address,
          notes: decision.notes,
          expiresAt: new Date(now.getTime() + CART_LIMITS.ttlMs),
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new AppError("Panier non créé. Réessayez.", 503, "CART_REF_EXHAUSTED");
}

/** Nettoyage quotidien : paniers jamais envoyés, gardés 30 jours pour les statistiques. */
export async function cleanupShopCarts(now = new Date()): Promise<number> {
  const { count } = await prisma.shopCart.deleteMany({ where: { usedAt: null, createdAt: { lt: new Date(now.getTime() - CART_LIMITS.keepMs) } } });
  return count;
}
