import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../database/client.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { notifyOrganizationPush, saveSubscription, sendTestPush, updatePreferences, type PushSender } from "./push.service.js";

describe.skipIf(!integrationEnabled)("notifications push (base réelle)", () => {
  let sent: Array<{ endpoint: string; payload: Record<string, unknown>; urgency: string }>;
  let gone: Set<string>;
  const sender: PushSender = async (subscription, payload, urgency) => {
    if (gone.has(subscription.endpoint)) throw Object.assign(new Error("Gone"), { statusCode: 410 });
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), urgency });
  };

  beforeEach(async () => {
    await resetDatabase();
    sent = [];
    gone = new Set();
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function device(userId: string, organizationId: string, name: string) {
    const endpoint = `https://push.example.com/${name}`;
    await saveSubscription({ userId, organizationId, endpoint, p256dh: "p256dh-key-xxxxxxxx", auth: "auth-key-xx", userAgent: null });
    return endpoint;
  }

  it("prévient le propriétaire et les employés pour un client qui attend, sur tous leurs appareils", async () => {
    const { organization, user: owner } = await createTestOrganization("Boutique");
    const employee = await prisma.user.create({ data: { organizationId: organization.id, email: "employe@example.com", passwordHash: "x", name: "Employé", role: "AGENT" } });
    const phone = await device(owner.id, organization.id, "owner-phone");
    const laptop = await device(owner.id, organization.id, "owner-laptop");
    const agentPhone = await device(employee.id, organization.id, "agent-phone");

    const delivered = await notifyOrganizationPush(organization.id, { category: "conversations", title: "Aïcha veut parler à une personne", body: "…", url: "#/conversations/abc" }, sender);

    expect(delivered).toBe(3);
    expect(sent.map((entry) => entry.endpoint).sort()).toEqual([agentPhone, laptop, phone].sort());
    expect(sent[0]).toMatchObject({ urgency: "high", payload: { url: "#/conversations/abc", category: "conversations" } });
  });

  it("le forfait et la connexion WhatsApp ne concernent que le propriétaire", async () => {
    const { organization, user: owner } = await createTestOrganization("Boutique");
    const employee = await prisma.user.create({ data: { organizationId: organization.id, email: "employe@example.com", passwordHash: "x", name: "Employé", role: "AGENT" } });
    const ownerPhone = await device(owner.id, organization.id, "owner");
    await device(employee.id, organization.id, "agent");

    await notifyOrganizationPush(organization.id, { category: "billing", title: "Forfait épuisé", body: "…" }, sender);
    await notifyOrganizationPush(organization.id, { category: "assistant", title: "WhatsApp déconnecté", body: "…" }, sender);

    expect(sent.map((entry) => entry.endpoint)).toEqual([ownerPhone, ownerPhone]);
  });

  it("respecte les catégories coupées, n'envoie rien aux autres entreprises ni aux comptes désactivés", async () => {
    const { organization, user: owner } = await createTestOrganization("Boutique");
    const { organization: other, user: otherOwner } = await createTestOrganization("Autre");
    const disabled = await prisma.user.create({ data: { organizationId: organization.id, email: "ancien@example.com", passwordHash: "x", name: "Ancien", role: "AGENT", active: false } });
    await device(owner.id, organization.id, "owner");
    await device(otherOwner.id, other.id, "other");
    await device(disabled.id, organization.id, "disabled");
    await updatePreferences(owner.id, "ADMIN", { orders: false });

    expect(await notifyOrganizationPush(organization.id, { category: "orders", title: "Commande", body: "…" }, sender)).toBe(0);
    expect(await notifyOrganizationPush(organization.id, { category: "payments", title: "Paiement", body: "…" }, sender)).toBe(1);
    expect(sent.map((entry) => entry.endpoint)).toEqual(["https://push.example.com/owner"]);
  });

  it("oublie un appareil que le service de notification ne connaît plus (application désinstallée)", async () => {
    const { organization, user: owner } = await createTestOrganization("Boutique");
    const old = await device(owner.id, organization.id, "old");
    const current = await device(owner.id, organization.id, "current");
    gone.add(old);

    expect(await notifyOrganizationPush(organization.id, { category: "orders", title: "Commande", body: "…" }, sender)).toBe(1);
    const remaining = await prisma.pushSubscription.findMany({ select: { endpoint: true, lastSuccessAt: true } });
    expect(remaining).toEqual([{ endpoint: current, lastSuccessAt: expect.any(Date) }]);
  });

  it("un appareil suit la personne connectée, et l'essai ne part que sur ses appareils", async () => {
    const { organization, user: owner } = await createTestOrganization("Boutique");
    const employee = await prisma.user.create({ data: { organizationId: organization.id, email: "employe@example.com", passwordHash: "x", name: "Employé", role: "AGENT" } });
    const shared = await device(owner.id, organization.id, "shared");
    await device(employee.id, organization.id, "shared");
    await device(owner.id, organization.id, "owner-own");

    expect(await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: shared } })).toMatchObject({ userId: employee.id });
    expect(await sendTestPush(owner.id, sender)).toBe(1);
    expect(sent.map((entry) => entry.endpoint)).toEqual(["https://push.example.com/owner-own"]);
  });
});
