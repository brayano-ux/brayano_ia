import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests } from "../notifications/customer-message.js";
import { changeOrderStatus } from "../orders/delivery.service.js";
import { applyAiOrder, previewAiOrder } from "../orders/orders.service.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { setOwnerAlertPauseForTests } from "../owner-control/owner-alerts.js";
import { buildCartMessage, createShopCart } from "../shop/cart.service.js";
import { buildShopReceipt } from "../shop/claim.js";
import { renderShopPage } from "../shop/shop-page.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { describePromoRefusal, evaluatePromo, normalizePromoCode, promoLabel, promoStatus, type PromoRule } from "./promo-logic.js";
import { checkPromo, countActivePromoCodes, createPromoCode } from "./promos.service.js";

const NOW = new Date("2026-12-10T09:00:00Z");
const TODAY = "2026-12-10";
const OWNER = "237690111222";
const CLIENT = "237690112233";
const ROBE = "11111111-1111-4111-8111-111111111111";

const rule = (overrides: Partial<PromoRule> = {}): PromoRule => ({
  code: "NOEL10", percentOff: 10, amountOff: null, minTotal: null, endsOn: null, maxUses: null, usedCount: 0, oncePerCustomer: false, active: true, ...overrides,
});

describe("codes promo : règles", () => {
  it("normalise le code saisi", () => {
    expect(normalizePromoCode(" noël 10 ")).toBe("NOEL10");
    expect(normalizePromoCode("vip-2026")).toBe("VIP-2026");
    expect(normalizePromoCode("ab")).toBeNull();
    expect(normalizePromoCode("code avec !")).toBeNull();
    expect(normalizePromoCode(42)).toBeNull();
  });

  it("calcule la réduction : pourcentage ou montant, jamais plus que le total", () => {
    expect(evaluatePromo(rule(), { code: "NOEL10", subtotal: 25_000, today: TODAY })).toEqual({ ok: true, code: "NOEL10", discount: 2_500, total: 22_500 });
    expect(evaluatePromo(rule({ percentOff: null, amountOff: 5_000 }), { code: "NOEL10", subtotal: 3_000, today: TODAY })).toEqual({ ok: true, code: "NOEL10", discount: 3_000, total: 0 });
    expect(evaluatePromo(rule(), { code: "NOEL10", subtotal: null, today: TODAY })).toEqual({ ok: true, code: "NOEL10", discount: null, total: null });
    expect(promoLabel(rule())).toBe("-10 %");
    expect(promoLabel(rule({ percentOff: null, amountOff: 2_000 }))).toBe("-2 000 FCFA");
  });

  it("refuse un code inconnu, arrêté, expiré, épuisé, sous le minimum ou déjà utilisé", () => {
    const check = (promo: PromoRule | null, extra: { subtotal?: number; usedByCustomer?: boolean } = {}) =>
      evaluatePromo(promo, { code: "NOEL10", subtotal: extra.subtotal ?? 25_000, today: TODAY, usedByCustomer: extra.usedByCustomer });
    expect(check(null)).toMatchObject({ ok: false, reason: "unknown" });
    expect(check(rule({ active: false }))).toMatchObject({ ok: false, reason: "unknown" });
    expect(check(rule({ endsOn: "2026-12-09" }))).toMatchObject({ ok: false, reason: "expired" });
    expect(check(rule({ endsOn: TODAY })).ok).toBe(true);
    expect(check(rule({ maxUses: 3, usedCount: 3 }))).toMatchObject({ ok: false, reason: "used_up" });
    expect(check(rule({ minTotal: 30_000 }))).toMatchObject({ ok: false, reason: "min_total" });
    expect(check(rule({ oncePerCustomer: true }), { usedByCustomer: true })).toMatchObject({ ok: false, reason: "already_used" });
    expect(describePromoRefusal({ ok: false, code: "NOEL10", reason: "expired", endsOn: "2026-12-09" }).fr).toBe("Le code NOEL10 a expiré (valable jusqu'au 9 décembre).");
    expect(describePromoRefusal({ ok: false, code: "NOEL10", reason: "min_total", minTotal: 30_000 }).fr).toBe("Le code NOEL10 est valable dès 30 000 FCFA d'achat.");
    expect(promoStatus(rule({ endsOn: "2026-12-01" }), TODAY)).toBe("expired");
  });

  it("récapitulatifs : la réduction apparaît avant le total", () => {
    const items = [{ productId: ROBE, name: "Robe rouge", quantity: 2, unitPrice: "12 500 FCFA", lineTotal: 25_000 }];
    const message = buildCartMessage({ ref: "B-ABCDEF", items, total: 22_500, customerName: "Awa", deliveryAddress: "Akwa", promoCode: "NOEL10", discount: 2_500 });
    expect(message).toContain("Code promo NOEL10 : -2 500 FCFA\nTotal : 22 500 FCFA");
    expect(buildShopReceipt("B-ABCDEF", { items, total: 22_500, deliveryAddress: "Akwa", promoCode: "NOEL10", discount: 2_500 })).toContain("🎁 Code NOEL10 : -2 500 FCFA\nTotal : 22 500 FCFA");
  });

  it("boutique : le champ « Code promo » n'apparaît que s'il y a un code en cours", () => {
    const base = { shopName: "Boutique Awa", slug: "awa", url: "https://x/awa", description: null, deliveryInfo: null, phone: null, products: [{ id: ROBE, name: "Robe", description: "", category: null, price: "10 000 FCFA", imageUrl: null, outOfStock: false }] };
    expect(renderShopPage({ ...base, promoEnabled: true }, "n")).toContain('name="promo"');
    expect(renderShopPage(base, "n")).not.toContain('name="promo"');
  });
});

function scriptInterpreter(answers: object[]) {
  let index = 0;
  const provider: AIProvider = {
    name: "fake",
    async generateResponse() {
      return { rawText: JSON.stringify(answers[Math.min(index++, answers.length - 1)]), latencyMs: 1 };
    },
    async transcribeAudio() { return ""; },
  };
  setOwnerCommandProvidersForTests([provider]);
}

describe.skipIf(!integrationEnabled)("codes promo (base réelle)", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
    setWhatsAppSenderForTests({ isConnected: () => true, send: async () => {} });
    setOwnerAlertPauseForTests(async () => {});
  });
  afterEach(() => {
    setWhatsAppSenderForTests(null);
    setOwnerAlertPauseForTests(null);
    setOwnerCommandProvidersForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup() {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.orderSettings.create({ data: { organizationId: organization.id, enabled: true } });
    await prisma.managerNumber.create({ data: { organizationId: organization.id, whatsappNumber: OWNER } });
    await prisma.product.create({ data: { id: ROBE, organizationId: organization.id, name: "Robe rouge", description: "Wax", price: "12 500 FCFA" } });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Awa" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: NOW } });
    const context = { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Awa" };
    return { organization, context };
  }
  const order = (promoCode?: string) => ({ action: "create" as const, items: [{ productId: ROBE, quantity: 2 }], address: "Akwa", ...(promoCode ? { promoCode } : {}) });
  const usedCount = async (code = "NOEL10") => (await prisma.promoCode.findFirstOrThrow({ where: { code } })).usedCount;

  it("en conversation : le code réduit le total, compte une utilisation ; l'annulation la rend", async () => {
    const { organization, context } = await setup();
    await createPromoCode(organization.id, { code: "noel10", percentOff: 10, endsOn: "2026-12-31" }, NOW);

    const preview = await previewAiOrder(order("Noel10"), organization.id, null);
    expect(preview.order?.total).toBe(22_500);
    expect(await usedCount()).toBe(0);

    const outcome = await applyAiOrder(order("Noel10"), context, NOW);
    expect(outcome?.kind).toBe("create");
    expect(outcome?.appendToReply).toContain("🎁 Code NOEL10 : -2 500 FCFA\nTotal : 22 500 FCFA");
    const saved = await prisma.order.findFirstOrThrow();
    expect(saved).toMatchObject({ promoCode: "NOEL10", discount: 2_500, total: 22_500 });
    expect(await usedCount()).toBe(1);

    await changeOrderStatus(organization.id, saved.id, { status: "CANCELLED" }, NOW);
    expect(await usedCount()).toBe(0);
    await changeOrderStatus(organization.id, saved.id, { status: "NEW" }, NOW);
    expect(await usedCount()).toBe(1);
  });

  it("code refusé : rien n'est enregistré et l'agent demande s'il faut commander sans", async () => {
    const { organization, context } = await setup();
    await createPromoCode(organization.id, { code: "VIP", amountOff: 5_000, maxUses: 1, oncePerCustomer: true }, NOW);

    const unknown = await applyAiOrder(order("FAUX"), context, NOW);
    expect(unknown?.kind).toBe("promo_invalid");
    expect(unknown?.replaceReply).toContain("Le code FAUX n'est pas valable. Voulez-vous que j'enregistre la commande sans ce code ?");

    expect((await applyAiOrder(order("vip"), context, NOW))?.kind).toBe("create");
    expect(await prisma.order.count()).toBe(1);
    // Utilisé une fois (et une seule utilisation au total) : refusé, aussi pour ce même client.
    const again = await applyAiOrder({ ...order("VIP"), items: [{ productId: ROBE, quantity: 1 }] }, context, NOW);
    expect(again?.kind).toBe("promo_invalid");
    expect(await prisma.order.count()).toBe(1);
    expect((await checkPromo(organization.id, { code: "VIP", subtotal: 10_000, contactJid: context.contactJid, now: NOW })).ok).toBe(false);
  });

  it("boutique : code vérifié dans le panier, refusé avec une phrase claire", async () => {
    const { organization } = await setup();
    await createPromoCode(organization.id, { code: "BIENVENUE", amountOff: 2_000, minTotal: 20_000 }, NOW);
    expect(await countActivePromoCodes(organization.id, NOW)).toBe(1);
    const catalog = await prisma.product.findMany({ where: { organizationId: organization.id }, select: { id: true, name: true, price: true, outOfStock: true, stockQuantity: true } });
    const cart = await createShopCart(organization.id, catalog, { items: [{ productId: ROBE, quantity: 2 }], name: "Awa", address: "Akwa", promo: "bienvenue" }, NOW);
    expect(cart).toMatchObject({ promoCode: "BIENVENUE", discount: 2_000, total: 23_000 });
    await expect(createShopCart(organization.id, catalog, { items: [{ productId: ROBE, quantity: 1 }], name: "Awa", address: "Akwa", promo: "BIENVENUE" }, NOW))
      .rejects.toThrow("Le code BIENVENUE est valable dès 20 000 FCFA d'achat.");
    await expect(createShopCart(organization.id, catalog, { items: [{ productId: ROBE, quantity: 1 }], name: "Awa", address: "Akwa", promo: "XYZ" }, NOW))
      .rejects.toThrow("Le code XYZ n'est pas valable.");
  });

  it("tableau de bord : un code en double, sans réduction ou déjà fini est refusé", async () => {
    const { organization } = await setup();
    await createPromoCode(organization.id, { code: "NOEL10", percentOff: 10 }, NOW);
    await expect(createPromoCode(organization.id, { code: "noel10", percentOff: 20 }, NOW)).rejects.toThrow("Le code NOEL10 existe déjà.");
    await expect(createPromoCode(organization.id, { code: "VIDE" }, NOW)).rejects.toThrow("Choisissez une réduction");
    await expect(createPromoCode(organization.id, { code: "TROP", percentOff: 95 }, NOW)).rejects.toThrow("entre 1 et 90");
    await expect(createPromoCode(organization.id, { code: "HIER", percentOff: 5, endsOn: "2026-12-01" }, NOW)).rejects.toThrow("déjà passée");
  });

  it("sur WhatsApp : créer, lister et arrêter un code", async () => {
    const { organization } = await setup();
    const ask = (text: string) => answerOwnerMessage(organization.id, `${OWNER}@s.whatsapp.net`, text, NOW, `${OWNER}@s.whatsapp.net`);
    scriptInterpreter([{ actions: [{ type: "create_promo", code: "NOEL10", percentOff: 10, amountOff: null, endsOn: "2026-12-31", maxUses: 50 }], message: null }]);
    const created = await ask("crée le code NOEL10 à -10 % jusqu'au 31 décembre, 50 max");
    expect(created).toContain("🎁 Code créé : *NOEL10* : -10 % · jusqu'au jeudi 31 décembre inclus · 0/50 utilisations");

    scriptInterpreter([{ actions: [{ type: "list_promos" }], message: null }]);
    expect(await ask("mes codes promo")).toContain("• *NOEL10* : -10 %");

    scriptInterpreter([{ actions: [{ type: "end_promo", code: "noel10" }], message: null }]);
    expect(await ask("arrête le code noel10")).toContain("Code *NOEL10* arrêté");
    expect((await checkPromo(organization.id, { code: "NOEL10", subtotal: 10_000, now: NOW })).ok).toBe(false);
  });
});
