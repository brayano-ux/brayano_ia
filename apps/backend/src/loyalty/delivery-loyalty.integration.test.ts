import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { buildOrderUpdateText, canMoveOrder, changeOrderStatus, createCourier, setCustomerSenderForTests } from "../orders/delivery.service.js";
import { listOrders } from "../orders/orders.service.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { deliveredLoyaltyLine, loadLoyaltyPromptSection, loyaltyStatusOf, redeemReward, updateLoyaltySettings } from "./loyalty.service.js";
import { buildWinbackText, runWinbacks } from "./winback.job.js";

/** Jeudi 10 décembre 2026, 10 h à Douala. */
const NOW = new Date("2026-12-10T09:00:00Z");
const DAY = 24 * 3600_000;
const CLIENT = "237690112233";
const JID = `${CLIENT}@s.whatsapp.net`;

describe("livraison et fidélité : règles", () => {
  it("étapes autorisées", () => {
    expect(canMoveOrder("CONFIRMED", "SHIPPED")).toBe(true);
    expect(canMoveOrder("SHIPPED", "DELIVERED")).toBe(true);
    expect(canMoveOrder("DELIVERED", "NEW")).toBe(false);
    expect(canMoveOrder("CANCELLED", "DELIVERED")).toBe(false);
  });

  it("message « en route » avec le livreur et le montant à régler", () => {
    const text = buildOrderUpdateText({ status: "SHIPPED", business: "Boutique Awa", customerName: "Paul Mbarga", items: [{ quantity: 2, name: "Robe" }], total: 15000, paid: false, courier: { name: "Jean", phone: "237677001122" } });
    expect(text).toContain("Bonne nouvelle Paul");
    expect(text).toContain("2 × Robe");
    expect(text).toContain("*Jean* (+237 6 77 00 11 22)");
    expect(text).toContain("15");
    expect(buildOrderUpdateText({ status: "SHIPPED", business: "B", customerName: null, items: [], total: 15000, paid: true, courier: null })).not.toContain("régler");
  });

  it("carte de fidélité : progression et carte complète", () => {
    const settings = { purchasesNeeded: 5, reward: "1 article offert" };
    expect(loyaltyStatusOf(3, 0, settings)).toMatchObject({ progress: 3, available: 0 });
    expect(loyaltyStatusOf(5, 0, settings)).toMatchObject({ progress: 0, earned: 1, available: 1 });
    expect(loyaltyStatusOf(5, 1, settings).available).toBe(0);
    expect(deliveredLoyaltyLine(loyaltyStatusOf(3, 0, settings))).toContain("3/5");
    expect(deliveredLoyaltyLine(loyaltyStatusOf(5, 0, settings))).toContain("complète");
  });

  it("texte de relance avec l'offre et la sortie STOP", () => {
    const text = buildWinbackText({ name: "Awa Ngo", business: "Boutique Awa", offer: "-10 % sur votre prochaine commande" });
    expect(text).toContain("Bonjour Awa");
    expect(text).toContain("-10 %");
    expect(text).toContain("STOP");
  });
});

describe.skipIf(!integrationEnabled)("livraison, fidélité et relance (base réelle)", () => {
  const sent: Array<{ jid: string; text: string }> = [];
  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
    sent.length = 0;
    setCustomerSenderForTests({ isConnected: () => true, send: async (_org, jid, text) => { sent.push({ jid, text }); } });
  });
  afterEach(() => {
    setCustomerSenderForTests(null);
    setOwnerCommandProvidersForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup() {
    const { organization } = await createTestOrganization("Boutique Awa");
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: JID, displayName: "Paul" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: new Date(NOW.getTime() - 60 * DAY) } });
    return { organization, contact, conversation };
  }

  async function order(organizationId: string, conversationId: string, options: { status?: "NEW" | "CONFIRMED" | "DELIVERED"; createdAt?: Date } = {}) {
    return prisma.order.create({
      data: {
        organizationId,
        conversationId,
        contactJid: JID,
        customerName: "Paul Mbarga",
        deliveryAddress: "Akwa",
        items: [{ quantity: 1, name: "Robe", unitPrice: "15 000 FCFA" }],
        total: 15000,
        status: options.status ?? "CONFIRMED",
        ...(options.createdAt ? { createdAt: options.createdAt } : {}),
      },
    });
  }

  it("en route puis livrée : le client est prévenu, la carte de fidélité avance", async () => {
    const { organization, conversation } = await setup();
    await updateLoyaltySettings(organization.id, { enabled: true, purchasesNeeded: 2, reward: "-20 %" });
    const courier = await createCourier(organization.id, { name: "Jean", phone: "677001122" });
    const first = await order(organization.id, conversation.id);

    const shipped = await changeOrderStatus(organization.id, first.id, { status: "SHIPPED", courierId: courier.id }, NOW);
    expect(shipped.customerNotified).toBe(true);
    expect(shipped.order.shippedAt).not.toBeNull();
    expect(sent.at(-1)!.text).toContain("en route avec *Jean*");

    await changeOrderStatus(organization.id, first.id, { status: "DELIVERED" }, NOW);
    expect(sent.at(-1)!.text).toContain("livrée");
    expect(sent.at(-1)!.text).toContain("1/2");

    const second = await order(organization.id, conversation.id);
    await changeOrderStatus(organization.id, second.id, { status: "DELIVERED" }, NOW);
    expect(sent.at(-1)!.text).toContain("complète");
    expect(sent.at(-1)!.text).toContain("-20 %");

    const listed = await listOrders(organization.id);
    expect(listed[0]!.loyalty).toMatchObject({ available: 1 });
    expect(listed.find((entry) => entry.id === first.id)!.courier?.name).toBe("Jean");
    expect(await loadLoyaltyPromptSection(organization.id, JID, NOW)).toContain("1 cadeau disponible");

    const third = await order(organization.id, conversation.id, { status: "NEW" });
    await redeemReward(organization.id, third.id);
    await expect(redeemReward(organization.id, third.id)).rejects.toThrow("pas de cadeau");

    const messages = await prisma.message.findMany({ where: { conversationId: conversation.id, direction: "OUTBOUND" } });
    expect(messages.every((message) => (message.aiMeta as { kind: string }).kind === "order_update")).toBe(true);
  });

  it("messages au client coupés : rien n'est envoyé", async () => {
    const { organization, conversation } = await setup();
    await prisma.orderSettings.create({ data: { organizationId: organization.id, customerUpdates: false } });
    const created = await order(organization.id, conversation.id);
    const result = await changeOrderStatus(organization.id, created.id, { status: "SHIPPED" }, NOW);
    expect(result.customerNotified).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("par WhatsApp : « la commande de Paul part avec Jean » puis « Paul est livré »", async () => {
    const { organization, conversation } = await setup();
    const created = await order(organization.id, conversation.id);
    const answers = [
      { actions: [{ type: "ship_order", customer: "paul", courier: "Jean" }], message: null },
      { actions: [{ type: "deliver_order", customer: "Paul" }], message: null },
    ];
    let index = 0;
    const provider: AIProvider = {
      name: "fake",
      async generateResponse() { return { rawText: JSON.stringify(answers[index++]), latencyMs: 1 }; },
      async transcribeAudio() { return ""; },
    };
    setOwnerCommandProvidersForTests([provider]);
    const owner = "237690111222@s.whatsapp.net";

    const ship = await answerOwnerMessage(organization.id, owner, "la commande de Paul part avec Jean", NOW, owner);
    expect(ship).toContain("en route avec *Jean*");
    expect(ship).toContain("prévenu");
    const afterShip = await prisma.order.findUniqueOrThrow({ where: { id: created.id }, include: { courier: true } });
    expect(afterShip.status).toBe("SHIPPED");
    expect(afterShip.courier?.name).toBe("Jean");

    const delivered = await answerOwnerMessage(organization.id, owner, "Paul est livré", NOW, owner);
    expect(delivered).toContain("Commande livrée");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: created.id } })).status).toBe("DELIVERED");
  });

  it("relance un client inactif une seule fois, avec l'offre", async () => {
    const { organization, conversation } = await setup();
    await updateLoyaltySettings(organization.id, { winbackEnabled: true, winbackDays: 30, winbackOffer: "-10 % sur votre prochaine commande" });
    await prisma.whatsAppAccount.create({ data: { organizationId: organization.id, phoneNumber: "237690000000", status: "CONNECTED" } });
    await order(organization.id, conversation.id, { status: "DELIVERED", createdAt: new Date(NOW.getTime() - 45 * DAY) });
    const deps = (out: Array<{ jid: string; text: string }>) => ({
      now: NOW,
      isConnected: () => true,
      send: async (_org: string, jid: string, text: string) => { out.push({ jid, text }); },
      sleep: async () => {},
      random: () => 0,
    });

    const out: Array<{ jid: string; text: string }> = [];
    expect(await runWinbacks(deps(out))).toBe(1);
    expect(out[0]!.jid).toBe(JID);
    expect(out[0]!.text).toContain("-10 %");
    expect(await runWinbacks(deps([]))).toBe(0);
    expect(await loadLoyaltyPromptSection(organization.id, JID, NOW)).toContain("offre de retour");
  });

  it("pas de relance pour un client récent ou qui a dit STOP", async () => {
    const { organization, contact, conversation } = await setup();
    await updateLoyaltySettings(organization.id, { winbackEnabled: true, winbackDays: 30 });
    await prisma.whatsAppAccount.create({ data: { organizationId: organization.id, phoneNumber: "237690000000", status: "CONNECTED" } });
    const recent = await order(organization.id, conversation.id, { status: "DELIVERED", createdAt: new Date(NOW.getTime() - 10 * DAY) });
    const deps = { now: NOW, isConnected: () => true, send: async () => {}, sleep: async () => {}, random: () => 0 };
    expect(await runWinbacks(deps)).toBe(0);

    await prisma.order.update({ where: { id: recent.id }, data: { createdAt: new Date(NOW.getTime() - 45 * DAY) } });
    await prisma.contact.update({ where: { id: contact.id }, data: { optedOut: true } });
    expect(await runWinbacks(deps)).toBe(0);
  });
});
