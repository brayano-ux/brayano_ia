import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { changeOrderStatus, setCustomerSenderForTests } from "../orders/delivery.service.js";
import { ensureReferralCode, findReferrer, normalizeReferralCode, rewardReferrer, takeReferralCreditDays } from "../referrals/referrals.service.js";
import { renderShopPage } from "../shop/shop-page.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";
import { parseRating, publicReviews, thanksText, tryRecordReview } from "./reviews.service.js";

const NOW = new Date("2026-12-10T09:00:00Z");
const DAY = 24 * 3600_000;
const JID = "237690112233@s.whatsapp.net";

describe("avis : lecture de la note", () => {
  it("reconnaît une note simple, avec commentaire ou en étoiles", () => {
    expect(parseRating("5")).toEqual({ rating: 5, comment: null });
    expect(parseRating("4 très bien, livreur rapide")).toEqual({ rating: 4, comment: "très bien, livreur rapide" });
    expect(parseRating("3/5")).toEqual({ rating: 3, comment: null });
    expect(parseRating("5 étoiles !")).toEqual({ rating: 5, comment: null });
    expect(parseRating("⭐⭐⭐⭐ merci")).toEqual({ rating: 4, comment: "merci" });
  });

  it("ignore ce qui n'est pas une note", () => {
    expect(parseRating("Bonjour")).toBeNull();
    expect(parseRating("2 robes rouges svp")).toBeNull();
    expect(parseRating("6")).toBeNull();
    expect(parseRating("10000")).toBeNull();
    expect(parseRating("15h")).toBeNull();
  });

  it("remercie, et s'excuse pour une note basse", () => {
    expect(thanksText(5)).toContain("⭐⭐⭐⭐⭐");
    expect(thanksText(2)).toContain("recontacter");
  });

  it("parrainage : codes lisibles", () => {
    expect(normalizeReferralCode(" ab-c2d3 ")).toBe("ABC2D3");
    expect(normalizeReferralCode("x")).toBeNull();
  });

  it("boutique : moyenne et commentaires affichés", () => {
    const html = renderShopPage({
      shopName: "Boutique Awa", slug: "awa", url: "https://x/boutique/awa", description: null, deliveryInfo: null, phone: null,
      products: [{ id: "p1", name: "Robe", description: "", category: null, price: "10 000 FCFA", imageUrl: null, outOfStock: false }],
      reviews: { average: 4.5, count: 2, latest: [{ name: "Paul", rating: 5, comment: "Super <b>service</b>" }] },
    }, "n");
    expect(html).toContain("4,5/5");
    expect(html).toContain("2 avis clients");
    expect(html).toContain("Super &lt;b&gt;service&lt;/b&gt;");
  });
});

describe.skipIf(!integrationEnabled)("avis et parrainage (base réelle)", () => {
  const sent: string[] = [];
  beforeEach(async () => {
    await resetDatabase();
    setBillingEnforcedForTests(false);
    sent.length = 0;
    setCustomerSenderForTests({ isConnected: () => true, send: async (_org, _jid, text) => { sent.push(text); } });
  });
  afterEach(() => setCustomerSenderForTests(null));
  afterAll(async () => { await disconnectTestDatabase(); });

  function fakeInstance(out: string[]): WhatsAppProvider {
    return { sendMessage: async (_jid: string, text: string) => { out.push(text); } } as unknown as WhatsAppProvider;
  }
  const incoming = (text: string): IncomingWhatsAppMessage => ({ fromJid: JID, text, externalId: `m-${text}`, timestamp: NOW.getTime() } as unknown as IncomingWhatsAppMessage);

  it("livrée → demande de note → « 5 super » enregistré, remercié et affiché sur la boutique", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: JID } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id } });
    const order = await prisma.order.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: JID, customerName: "Paul Mbarga", deliveryAddress: "Akwa", items: [{ quantity: 1, name: "Robe" }], total: 10000, status: "SHIPPED" },
    });

    await changeOrderStatus(organization.id, order.id, { status: "DELIVERED" }, NOW);
    expect(sent.at(-1)).toContain("note de 1 à 5");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).reviewRequestedAt).not.toBeNull();

    const replies: string[] = [];
    // Un message ordinaire n'est pas pris pour une note : l'agent répond normalement.
    expect(await tryRecordReview({ organizationId: organization.id, instance: fakeInstance(replies), conversation }, incoming("Vous avez des sacs ?"), NOW)).toBe(false);
    expect(await tryRecordReview({ organizationId: organization.id, instance: fakeInstance(replies), conversation }, incoming("5 super service"), NOW)).toBe(true);
    expect(replies[0]).toContain("Merci beaucoup");
    // Une seule note par commande : « 4 » ensuite est une conversation normale.
    expect(await tryRecordReview({ organizationId: organization.id, instance: fakeInstance(replies), conversation }, incoming("4"), NOW)).toBe(false);

    const shown = await publicReviews(organization.id);
    expect(shown).toMatchObject({ average: 5, count: 1 });
    expect(shown!.latest[0]).toMatchObject({ name: "Paul", comment: "super service" });

    const review = await prisma.review.findFirstOrThrow({ where: { organizationId: organization.id } });
    await prisma.review.update({ where: { id: review.id }, data: { hidden: true } });
    expect(await publicReviews(organization.id)).toBeNull();
  });

  it("pas de demande de note si l'option est coupée ; note trop tardive ignorée", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.orderSettings.create({ data: { organizationId: organization.id, reviewRequests: false } });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: JID } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id } });
    const order = await prisma.order.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: JID, customerName: "Paul", deliveryAddress: "Akwa", items: [], status: "SHIPPED" },
    });
    await changeOrderStatus(organization.id, order.id, { status: "DELIVERED" }, NOW);
    expect(sent.at(-1)).not.toContain("note de 1 à 5");

    await prisma.order.update({ where: { id: order.id }, data: { reviewRequestedAt: new Date(NOW.getTime() - 5 * DAY) } });
    expect(await tryRecordReview({ organizationId: organization.id, instance: fakeInstance([]), conversation }, incoming("5"), NOW)).toBe(false);
  });

  it("parrainage : mois offert au parrain abonné, une seule fois", async () => {
    const { organization: referrer } = await createTestOrganization("Parrain");
    const code = await ensureReferralCode(referrer.id);
    expect(await ensureReferralCode(referrer.id)).toBe(code);
    expect(await findReferrer(code.toLowerCase())).toBe(referrer.id);
    expect(await findReferrer("ZZZZZZ")).toBeNull();

    const expiresAt = new Date(NOW.getTime() + 10 * DAY);
    await prisma.billingSubscription.create({ data: { organizationId: referrer.id, plan: "pro", messageLimit: 1000, expiresAt } });
    const { organization: referee } = await createTestOrganization("Filleul");
    await prisma.organization.update({ where: { id: referee.id }, data: { referredById: referrer.id } });

    expect(await rewardReferrer(prisma, referee.id, NOW)).toBe(referrer.id);
    const extended = await prisma.billingSubscription.findUniqueOrThrow({ where: { organizationId: referrer.id } });
    expect(extended.expiresAt.getTime()).toBe(expiresAt.getTime() + 30 * DAY);
    expect(await rewardReferrer(prisma, referee.id, NOW)).toBeNull();
  });

  it("parrainage : parrain jamais abonné → 30 jours mis de côté pour son premier abonnement", async () => {
    const { organization: referrer } = await createTestOrganization("Parrain");
    const { organization: referee } = await createTestOrganization("Filleul");
    await prisma.organization.update({ where: { id: referee.id }, data: { referredById: referrer.id } });
    await rewardReferrer(prisma, referee.id, NOW);
    expect(await takeReferralCreditDays(prisma, referrer.id)).toBe(30);
    expect(await takeReferralCreditDays(prisma, referrer.id)).toBe(0);
  });

  it("parrainage : abonnement terminé → réactivé 30 jours", async () => {
    const { organization: referrer } = await createTestOrganization("Parrain");
    await prisma.billingSubscription.create({ data: { organizationId: referrer.id, plan: "pro", messageLimit: 1000, status: "INACTIVE", expiresAt: new Date(NOW.getTime() - DAY), messagesUsed: 900 } });
    const { organization: referee } = await createTestOrganization("Filleul");
    await prisma.organization.update({ where: { id: referee.id }, data: { referredById: referrer.id } });
    await rewardReferrer(prisma, referee.id, NOW);
    const subscription = await prisma.billingSubscription.findUniqueOrThrow({ where: { organizationId: referrer.id } });
    expect(subscription.status).toBe("ACTIVE");
    expect(subscription.messagesUsed).toBe(0);
    expect(subscription.expiresAt.getTime()).toBe(NOW.getTime() + 30 * DAY);
  });
});
