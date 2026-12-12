import { publicReviews } from "../reviews/reviews.service.js";
import { countActivePromoCodes } from "../promos/promos.service.js";
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { evaluateRateLimit, isRateLimited, recordFailure } from "../auth/rate-limit.js";
import type { OrderLine } from "../orders/order-logic.js";
import { AppError, ValidationError } from "../shared/errors.js";
import { prisma } from "../database/client.js";
import { cartWhatsAppLink, createShopCart, type CartBody } from "./cart.service.js";
import { renderCartPage, renderShopMessagePage, renderShopPage, shopContentSecurityPolicy } from "./shop-page.js";
import { getShopOverview, loadPublicShop, publicShopUrl, SHOP_TEXT_LIMITS, updateShopSettings } from "./shop.service.js";
import { slugProblem } from "./shop-rules.js";

/**
 * Boutique en ligne : pages publiques (/boutique/<slug>, sans connexion) et réglages du tableau de bord.
 * Anti-abus : une adresse IP qui enchaîne les adresses inexistantes est bloquée AVANT toute lecture en base
 * (énumération des boutiques), et la création de paniers est limitée par IP et par boutique.
 */

const MISSES = { count: 30, windowMs: 10 * 60_000 };
const CARTS_PER_IP = { count: 20, windowMs: 10 * 60_000 };
const CARTS_PER_SHOP = { count: 200, windowMs: 60 * 60_000 };

const updateShopSchema = z.object({
  enabled: z.boolean().optional(),
  slug: z.string().trim().max(60).optional(),
  description: z.string().max(SHOP_TEXT_LIMITS.description * 2).nullable().optional(),
  deliveryInfo: z.string().max(SHOP_TEXT_LIMITS.deliveryInfo * 2).nullable().optional(),
}).strict();

function sendHtml(reply: FastifyReply, status: number, render: (nonce: string) => string) {
  const nonce = randomBytes(16).toString("base64");
  return reply
    .code(status)
    .header("Content-Type", "text/html; charset=utf-8")
    .header("Content-Security-Policy", shopContentSecurityPolicy(nonce))
    .header("Cache-Control", "no-store")
    .send(render(nonce));
}

function clientIp(request: FastifyRequest): string {
  return request.ip || "unknown";
}

function notFound(reply: FastifyReply, request: FastifyRequest) {
  recordFailure(`shop-miss:${clientIp(request)}`, MISSES.windowMs);
  return sendHtml(reply, 404, (nonce) => renderShopMessagePage("Boutique introuvable", "Cette boutique n'existe pas ou est fermée pour le moment.", nonce));
}

function tooMany(reply: FastifyReply) {
  return sendHtml(reply, 429, (nonce) => renderShopMessagePage("Trop de tentatives", "Réessayez dans quelques minutes.", nonce));
}

export async function shopRoute(app: FastifyInstance) {
  app.get("/boutique/:slug", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    if (isRateLimited(`shop-miss:${clientIp(request)}`, MISSES.count)) return tooMany(reply);
    const shop = await loadPublicShop(slug.toLowerCase());
    if (!shop) return notFound(reply, request);
    const reviews = await publicReviews(shop.settings.organizationId).catch(() => null);
    const promoEnabled = (await countActivePromoCodes(shop.settings.organizationId).catch(() => 0)) > 0;
    return sendHtml(reply, 200, (nonce) => renderShopPage({
      shopName: shop.organizationName,
      slug: shop.settings.slug,
      url: publicShopUrl(shop.settings.slug),
      description: shop.settings.description,
      deliveryInfo: shop.settings.deliveryInfo,
      products: shop.products,
      phone: shop.number.phone,
      reviews,
      promoEnabled,
    }, nonce));
  });

  app.post("/boutique/:slug/panier", { bodyLimit: 32 * 1024 }, async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const ip = clientIp(request);
    if (isRateLimited(`shop-miss:${ip}`, MISSES.count)) throw new AppError("Trop de tentatives. Réessayez dans quelques minutes.", 429, "RATE_LIMITED");
    if (!evaluateRateLimit(`shop-cart:${ip}`, CARTS_PER_IP.count, CARTS_PER_IP.windowMs)) {
      throw new AppError("Trop de paniers préparés. Réessayez dans quelques minutes.", 429, "RATE_LIMITED");
    }
    const shop = await loadPublicShop(slug.toLowerCase());
    if (!shop) {
      recordFailure(`shop-miss:${ip}`, MISSES.windowMs);
      throw new AppError("Cette boutique est fermée pour le moment.", 404, "SHOP_NOT_FOUND");
    }
    if (!evaluateRateLimit(`shop-cart-shop:${shop.settings.organizationId}`, CARTS_PER_SHOP.count, CARTS_PER_SHOP.windowMs)) {
      throw new AppError("La boutique reçoit beaucoup de commandes en ce moment. Réessayez dans quelques minutes.", 429, "RATE_LIMITED");
    }
    const body = (request.body && typeof request.body === "object" ? request.body : {}) as CartBody;
    const cart = await createShopCart(shop.settings.organizationId, shop.products, body);
    return reply.code(201).send({ ref: cart.ref, token: cart.viewToken });
  });

  app.get("/boutique/:slug/panier/:ref", async (request, reply) => {
    const { slug, ref } = request.params as { slug: string; ref: string };
    const { k } = request.query as { k?: string };
    const ip = clientIp(request);
    if (isRateLimited(`shop-miss:${ip}`, MISSES.count)) return tooMany(reply);
    const settings = slugProblem(slug.toLowerCase()) ? null : await prisma.shopSettings.findUnique({ where: { slug: slug.toLowerCase() }, include: { organization: { select: { name: true } } } });
    const cart = settings && /^B-[2-9A-HJ-NP-Z]{6}$/.test(ref)
      ? await prisma.shopCart.findUnique({ where: { organizationId_ref: { organizationId: settings.organizationId, ref } } })
      : null;
    // Jeton faux ou absent : même réponse qu'un panier inexistant (on ne confirme pas qu'une référence existe).
    if (!settings || !cart || !k || k !== cart.viewToken) return notFound(reply, request);
    const shop = await loadPublicShop(settings.slug);
    const items = cart.items as unknown as OrderLine[];
    const shopUrl = publicShopUrl(settings.slug);
    return sendHtml(reply, 200, (nonce) => renderCartPage({
      shopName: settings.organization.name,
      shopUrl,
      ref: cart.ref,
      items,
      total: cart.total,
      promoCode: cart.promoCode,
      discount: cart.discount,
      deliveryAddress: cart.deliveryAddress,
      whatsappLink: shop?.number.phone ? cartWhatsAppLink(shop.number.phone, { ...cart, items }) : null,
      used: Boolean(cart.usedAt),
      expired: cart.expiresAt <= new Date(),
    }, nonce));
  });

  app.get("/organizations/:orgId/shop", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return getShopOverview(orgId);
  });

  app.put("/organizations/:orgId/shop", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = updateShopSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message);
    return updateShopSettings(orgId, parsed.data);
  });
}
