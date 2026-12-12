import { extractText, getDocumentProxy } from "unpdf";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests, type CustomerDocument } from "../notifications/customer-message.js";
import { setOwnerAlertPauseForTests } from "../owner-control/owner-alerts.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { changeOrderStatus } from "./delivery.service.js";
import { updateOrderPayment, updateOrderSettings } from "./orders.service.js";
import { buildReceiptPdf, fitText, receiptFileName, textWidth, toWinAnsi, type ReceiptData } from "./receipt-pdf.js";
import { renderOrderReceipt, sendOrderReceipt } from "./receipt.service.js";

const NOW = new Date("2026-12-10T13:05:00Z");
const CLIENT = "237690112233";

async function pdfText(pdf: Buffer): Promise<string> {
  const document = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(document, { mergePages: true });
  return text.replace(/\s+/g, " ");
}

const sample: ReceiptData = {
  business: "Boutique Awa 👗",
  businessPhone: "+237 6 90 11 12 22",
  number: "B-7K2M9Q",
  issuedAt: "10 décembre 2026 à 14:05",
  customer: { name: "Awa Ngono", phone: "+237 6 90 11 22 33", address: "Akwa, près de la pharmacie" },
  lines: [
    { quantity: 2, name: "Robe wax « Élégance »", unitPrice: "12 500 FCFA", lineTotal: 25_000 },
    { quantity: 1, name: "Sac en cuir", unitPrice: "8 000 FCFA", lineTotal: 8_000 },
  ],
  total: 29_700,
  promo: { code: "NOEL10", discount: 3_300 },
  paymentLine: "Payée le 10 décembre 2026 · Orange Money",
  paid: true,
};

describe("reçu PDF : fabrication", () => {
  it("encode le français et retire les émojis", () => {
    expect(toWinAnsi("Élégance à 12 000 FCFA — œuvre « top » 👗")).toBe("Élégance à 12 000 FCFA \u0097 \u009cuvre « top »");
    expect(textWidth("0000", 10)).toBeCloseTo(22.24);
    expect(fitText(toWinAnsi("Un très long nom d'article qui ne tient pas"), 80, 10).endsWith("\u0085")).toBe(true);
    expect(receiptFileName("Boutique Awa & Fils", "B-7K2M9Q")).toBe("Recu-Boutique-Awa-Fils-B-7K2M9Q.pdf");
  });

  it("produit un vrai PDF lisible, avec articles, code promo, total et paiement", async () => {
    const pdf = buildReceiptPdf(sample, NOW);
    expect(pdf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    const text = await pdfText(pdf);
    for (const expected of ["Boutique Awa", "REÇU", "N° B-7K2M9Q", "Awa Ngono", "Robe wax « Élégance »", "25 000 FCFA", "Sous-total", "33 000 FCFA", "Code promo NOEL10", "-3 300 FCFA", "29 700 FCFA", "Payée le 10 décembre 2026 · Orange Money", "Merci pour votre confiance"]) {
      expect(text).toContain(expected);
    }
  });
});

describe.skipIf(!integrationEnabled)("reçu envoyé au client (base réelle)", () => {
  const documents: Array<{ jid: string; document: CustomerDocument }> = [];
  const texts: string[] = [];
  beforeEach(async () => {
    await resetDatabase();
    setBillingEnforcedForTests(false);
    documents.length = 0;
    texts.length = 0;
    setWhatsAppSenderForTests({
      isConnected: () => true,
      send: async (_org, _jid, text) => { texts.push(text); },
      sendDocument: async (_org, jid, document) => { documents.push({ jid, document }); },
    });
    setOwnerAlertPauseForTests(async () => {});
  });
  afterEach(() => {
    setWhatsAppSenderForTests(null);
    setOwnerAlertPauseForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup() {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.orderSettings.create({ data: { organizationId: organization.id, enabled: true } });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Awa" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: NOW } });
    const order = await prisma.order.create({
      data: {
        organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, customerName: "Awa Ngono", deliveryAddress: "Akwa",
        items: [{ productId: "p1", name: "Robe rouge", quantity: 2, unitPrice: "12 500 FCFA", lineTotal: 25_000 }], total: 22_500, promoCode: "NOEL10", discount: 2_500, status: "CONFIRMED",
      },
    });
    return { organization, conversation, order };
  }

  it("payée : le reçu part une fois (pas une seconde fois à la livraison), et reste dans la conversation", async () => {
    const { organization, conversation, order } = await setup();
    const paid = await updateOrderPayment(organization.id, order.id, { paymentStatus: "PAID", paymentMethod: "Orange Money" });
    expect(paid.receiptSent).toBe(true);
    expect(documents).toHaveLength(1);
    expect(documents[0]!.jid).toBe(`${CLIENT}@s.whatsapp.net`);
    expect(documents[0]!.document).toMatchObject({ mimeType: "application/pdf", fileName: expect.stringMatching(/^Recu-Boutique-Awa-[0-9A-F]{8}\.pdf$/) });
    expect(documents[0]!.document.caption).toContain("Votre reçu chez *Boutique Awa*");
    const text = await pdfText(documents[0]!.document.data);
    expect(text).toContain("Payée le");
    expect(text).toContain("Orange Money");
    expect(text).toContain("22 500 FCFA");

    const delivered = await changeOrderStatus(organization.id, order.id, { status: "DELIVERED" }, NOW);
    expect(delivered.receiptSent).toBe(false);
    expect(documents).toHaveLength(1);
    const inbox = await prisma.message.findMany({ where: { conversationId: conversation.id }, orderBy: { createdAt: "asc" } });
    expect(inbox.some((message) => message.content.startsWith("🧾 Reçu envoyé (PDF)") && (message.aiMeta as { kind?: string }).kind === "order_receipt")).toBe(true);
  });

  it("livrée sans être marquée payée : le reçu part après le message « livrée »", async () => {
    const { organization, order } = await setup();
    const delivered = await changeOrderStatus(organization.id, order.id, { status: "DELIVERED" }, NOW);
    expect(delivered.customerNotified).toBe(true);
    expect(delivered.receiptSent).toBe(true);
    expect(texts[0]).toContain("livrée");
    expect(await pdfText(documents[0]!.document.data)).toContain("paiement à la réception");
  });

  it("réglage désactivé : rien d'automatique, mais le propriétaire peut l'envoyer lui-même", async () => {
    const { organization, order } = await setup();
    await updateOrderSettings(organization.id, { receipts: false });
    expect((await updateOrderPayment(organization.id, order.id, { paymentStatus: "PAID" })).receiptSent).toBe(false);
    expect(documents).toHaveLength(0);
    expect(await sendOrderReceipt(organization.id, order.id, "manual", NOW)).toBe(true);
    expect(await sendOrderReceipt(organization.id, order.id, "manual", NOW)).toBe(true);
    expect(documents).toHaveLength(2);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).receiptSentAt).not.toBeNull();
  });

  it("WhatsApp déconnecté : le reçu n'est pas marqué envoyé, il partira au prochain déclencheur", async () => {
    const { organization, order } = await setup();
    setWhatsAppSenderForTests({ isConnected: () => false, send: async () => {}, sendDocument: async () => {} });
    expect(await sendOrderReceipt(organization.id, order.id, "paid", NOW)).toBe(false);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).receiptSentAt).toBeNull();
  });

  it("aperçu du reçu pour le tableau de bord", async () => {
    const { organization, order } = await setup();
    const receipt = await renderOrderReceipt(organization.id, order.id, NOW);
    expect(receipt?.fileName).toMatch(/\.pdf$/);
    const text = await pdfText(receipt!.pdf);
    expect(text).toContain("Code promo NOEL10");
    expect(text).toContain("paiement à régler");
    expect(await renderOrderReceipt(organization.id, "00000000-0000-4000-8000-000000000000", NOW)).toBeNull();
  });
});
