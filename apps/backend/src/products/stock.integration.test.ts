import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests } from "../notifications/customer-message.js";
import { changeOrderStatus } from "../orders/delivery.service.js";
import { decideOrder, describeOrderOutcome } from "../orders/order-logic.js";
import { applyAiOrder } from "../orders/orders.service.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { buildMorningDigestText } from "../owner-control/morning-digest.job.js";
import { setOwnerAlertPauseForTests } from "../owner-control/owner-alerts.js";
import { createShopCart } from "../shop/cart.service.js";
import { fewLeftLabel } from "../shop/shop-page.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { updateProduct } from "./products.service.js";
import { buildStockAlert, listLowStock, releaseStockForOrder, stockAlertOf, stockLinesOf } from "./stock.service.js";

const NOW = new Date("2026-12-10T09:00:00Z");
const OWNER = "237690111222";
const CLIENT = "237690112233";
const ROBE = "11111111-1111-4111-8111-111111111111";
const SAC = "22222222-2222-4222-8222-222222222222";

describe("stock en quantités : règles", () => {
  it("lit les lignes d'une commande et fusionne les doublons", () => {
    expect(stockLinesOf([{ productId: ROBE, quantity: 2 }, { productId: ROBE, quantity: 1 }, { productId: SAC, quantity: 0 }, { name: "sans id", quantity: 1 }, null])).toEqual([{ productId: ROBE, quantity: 3 }]);
    expect(stockLinesOf(null)).toEqual([]);
  });

  it("alerte seulement au passage du seuil ou quand l'article s'épuise", () => {
    expect(stockAlertOf({ before: 5, after: 3, alertAt: 3 })).toBe("low");
    expect(stockAlertOf({ before: 3, after: 2, alertAt: 3 })).toBeNull();
    expect(stockAlertOf({ before: 2, after: 0, alertAt: 3 })).toBe("empty");
    expect(stockAlertOf({ before: 0, after: 0, alertAt: 3 })).toBeNull();
    expect(stockAlertOf({ before: 10, after: 8, alertAt: 3 })).toBeNull();
    expect(buildStockAlert([{ productId: ROBE, name: "Robe rouge", before: 4, after: 2, alertAt: 3 }])?.title).toBe("⚠️ Stock bas : plus que 2 × Robe rouge");
    expect(buildStockAlert([{ productId: ROBE, name: "Robe rouge", before: 1, after: 0, alertAt: 3 }])?.title).toBe("🚫 Stock épuisé : Robe rouge");
    expect(buildStockAlert([{ productId: ROBE, name: "Robe rouge", before: 9, after: 8, alertAt: 3 }])).toBeNull();
  });

  it("refuse de commander plus que le stock, et le dit au client", () => {
    const catalog = [{ id: ROBE, name: "Robe rouge", price: "10 000 FCFA", stockQuantity: 2 }, { id: SAC, name: "Sac", price: "5 000 FCFA", stockQuantity: null }];
    const request = { action: "create" as const, items: [{ productId: ROBE, quantity: 3 }], customerName: "Awa", address: "Akwa" };
    const decision = decideOrder({ request, catalog });
    expect(decision).toEqual({ kind: "not_enough_stock", lines: [{ name: "Robe rouge", available: 2 }] });
    expect(describeOrderOutcome(decision).replaceReply).toContain("il ne reste que 2 × Robe rouge");
    expect(decideOrder({ request: { ...request, items: [{ productId: ROBE, quantity: 2 }, { productId: SAC, quantity: 50 }] }, catalog }).kind).toBe("create");
    expect(decideOrder({ request, catalog: [{ ...catalog[0]!, stockQuantity: 0 }] }).kind).toBe("out_of_stock");
  });

  it("boutique : « Plus que N » quand il en reste peu", () => {
    expect(fewLeftLabel({ stockQuantity: 2, lowStockAlert: 3 })).toBe("Plus que 2");
    expect(fewLeftLabel({ stockQuantity: 8, lowStockAlert: 3 })).toBeNull();
    expect(fewLeftLabel({ stockQuantity: 5, lowStockAlert: 50 })).toBe("Plus que 5");
    expect(fewLeftLabel({ stockQuantity: null })).toBeNull();
    expect(fewLeftLabel({ stockQuantity: 0 })).toBeNull();
  });

  it("résumé du matin : les articles à refaire", () => {
    const text = buildMorningDigestText({ business: "Boutique Awa", today: "2026-12-10", appointments: null, deliveries: [], newOrders: 0, waiting: [], paymentsToCheck: 0, lowStock: [{ name: "Robe rouge", quantity: 2 }, { name: "Sac", quantity: 0 }] });
    expect(text).toContain("Stock à refaire (2)");
    expect(text).toContain("• Robe rouge : plus que 2");
    expect(text).toContain("• Sac : épuisé");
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

describe.skipIf(!integrationEnabled)("stock en quantités (base réelle)", () => {
  const sent: Array<{ jid: string; text: string }> = [];
  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
    sent.length = 0;
    setWhatsAppSenderForTests({ isConnected: () => true, send: async (_org, jid, text) => { sent.push({ jid, text }); } });
    setOwnerAlertPauseForTests(async () => {});
  });
  afterEach(() => {
    setWhatsAppSenderForTests(null);
    setOwnerAlertPauseForTests(null);
    setOwnerCommandProvidersForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  const toOwner = () => sent.filter((entry) => entry.jid === `${OWNER}@s.whatsapp.net`).map((entry) => entry.text);

  async function setup() {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.orderSettings.create({ data: { organizationId: organization.id, enabled: true } });
    await prisma.managerNumber.create({ data: { organizationId: organization.id, whatsappNumber: OWNER } });
    const robe = await prisma.product.create({ data: { id: ROBE, organizationId: organization.id, name: "Robe rouge", description: "Wax", price: "10 000 FCFA", stockQuantity: 5 } });
    const sac = await prisma.product.create({ data: { id: SAC, organizationId: organization.id, name: "Sac", description: "Cuir", price: "5 000 FCFA" } });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Awa" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: NOW } });
    const context = { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Awa" };
    return { organization, robe, sac, context };
  }
  const stockOf = async (id: string) => prisma.product.findUniqueOrThrow({ where: { id }, select: { stockQuantity: true, outOfStock: true } });

  it("une commande de l'agent baisse le stock (seulement des articles comptés) et prévient au passage du seuil", async () => {
    const { robe, sac, context } = await setup();
    const outcome = await applyAiOrder({ action: "create", items: [{ productId: robe.id, quantity: 2 }, { productId: sac.id, quantity: 4 }], address: "Akwa" }, context, NOW);
    expect(outcome?.kind).toBe("create");
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 3, outOfStock: false });
    expect(await stockOf(sac.id)).toEqual({ stockQuantity: null, outOfStock: false });
    const order = await prisma.order.findFirstOrThrow({ where: { organizationId: context.organizationId } });
    expect(order.stockTaken).toEqual([{ productId: robe.id, quantity: 2 }]);
    await vi.waitFor(() => expect(toOwner().some((text) => text.includes("Stock bas : plus que 3 × Robe rouge"))).toBe(true));
  });

  it("à 0, l'article passe en rupture ; l'annulation le remet en stock et le rend disponible", async () => {
    const { robe, context } = await setup();
    await prisma.product.update({ where: { id: robe.id }, data: { stockQuantity: 2 } });
    const tooMany = await applyAiOrder({ action: "create", items: [{ productId: robe.id, quantity: 3 }], address: "Akwa" }, context, NOW);
    expect(tooMany?.kind).toBe("not_enough_stock");
    expect(await prisma.order.count()).toBe(0);

    await applyAiOrder({ action: "create", items: [{ productId: robe.id, quantity: 2 }], address: "Akwa" }, context, NOW);
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 0, outOfStock: true });
    await vi.waitFor(() => expect(toOwner().some((text) => text.includes("Stock épuisé : Robe rouge"))).toBe(true));

    const order = await prisma.order.findFirstOrThrow();
    await changeOrderStatus(context.organizationId, order.id, { status: "CANCELLED" }, NOW);
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 2, outOfStock: false });
    // Remise en stock une seule fois, même si on la redemande.
    expect(await releaseStockForOrder(context.organizationId, order.id)).toEqual([]);
    expect((await stockOf(robe.id)).stockQuantity).toBe(2);
    // Commande réactivée : les articles ressortent du stock ; annulée à nouveau : ils reviennent.
    await changeOrderStatus(context.organizationId, order.id, { status: "CONFIRMED" }, NOW);
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 0, outOfStock: true });
    await changeOrderStatus(context.organizationId, order.id, { status: "CANCELLED" }, NOW);
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 2, outOfStock: false });
  });

  it("le client annule lui-même sa commande : le stock revient", async () => {
    const { robe, context } = await setup();
    await applyAiOrder({ action: "create", items: [{ productId: robe.id, quantity: 1 }], address: "Akwa" }, context, NOW);
    expect((await stockOf(robe.id)).stockQuantity).toBe(4);
    const outcome = await applyAiOrder({ action: "cancel" }, context, NOW);
    expect(outcome?.kind).toBe("cancel");
    expect((await stockOf(robe.id)).stockQuantity).toBe(5);
  });

  it("boutique : le panier refuse plus que le stock", async () => {
    const { organization, robe } = await setup();
    const catalog = await prisma.product.findMany({ where: { organizationId: organization.id }, select: { id: true, name: true, price: true, outOfStock: true, stockQuantity: true } });
    await expect(createShopCart(organization.id, catalog, { items: [{ productId: robe.id, quantity: 6 }], name: "Awa", address: "Akwa" }, NOW)).rejects.toThrow("Il ne reste que 5 × Robe rouge");
    const cart = await createShopCart(organization.id, catalog, { items: [{ productId: robe.id, quantity: 5 }], name: "Awa", address: "Akwa" }, NOW);
    expect(cart.total).toBe(50_000);
  });

  it("tableau de bord : une quantité fixe la rupture ; « de nouveau disponible » à 0 arrête de compter", async () => {
    const { organization, robe } = await setup();
    await updateProduct(organization.id, robe.id, { stockQuantity: 0 });
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 0, outOfStock: true });
    await updateProduct(organization.id, robe.id, { stockQuantity: 7 });
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: 7, outOfStock: false });
    await updateProduct(organization.id, robe.id, { stockQuantity: 0 });
    await updateProduct(organization.id, robe.id, { outOfStock: false });
    expect(await stockOf(robe.id)).toEqual({ stockQuantity: null, outOfStock: false });
  });

  it("sur WhatsApp : « il me reste 10 », « j'ai reçu 20 », « mon stock »", async () => {
    const { organization, robe, sac } = await setup();
    const ask = (text: string) => answerOwnerMessage(organization.id, `${OWNER}@s.whatsapp.net`, text, NOW, `${OWNER}@s.whatsapp.net`);

    scriptInterpreter([{ actions: [{ type: "set_quantity", productId: sac.id, quantity: 10, mode: "set" }], message: null }]);
    expect(await ask("il me reste 10 sacs")).toContain("*Sac* : *10* en stock. Je baisse le stock à chaque commande");
    scriptInterpreter([{ actions: [{ type: "set_quantity", productId: robe.id, quantity: 20, mode: "add" }], message: null }]);
    expect(await ask("j'ai reçu 20 robes rouges")).toContain("*Robe rouge* : +20 → *25* en stock.");
    await prisma.product.update({ where: { id: sac.id }, data: { stockQuantity: 2 } });

    scriptInterpreter([{ actions: [{ type: "stock_report" }], message: null }]);
    const report = await ask("mon stock");
    expect(report).toContain("• Sac : 2 ⚠️");
    expect(report).toContain("• Robe rouge : 25");
    expect(report.indexOf("Sac")).toBeLessThan(report.indexOf("Robe rouge"));
    expect(await listLowStock(organization.id)).toEqual([{ name: "Sac", quantity: 2 }]);

    scriptInterpreter([{ actions: [{ type: "set_quantity", productId: sac.id, quantity: 0, mode: "set" }], message: null }]);
    expect(await ask("plus de sacs")).toContain("0 en stock, en rupture");
    expect(await stockOf(sac.id)).toEqual({ stockQuantity: 0, outOfStock: true });
  });
});
