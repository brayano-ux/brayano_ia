import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../whatsapp/whatsapp.registry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../whatsapp/whatsapp.registry.js")>();
  return { ...original, sendWhatsAppMessageForOrg: async () => undefined, getWhatsAppAccountStatus: () => "CONNECTED" };
});

import type { FastifyInstance } from "fastify";
import { buildServer } from "../app.js";
import { resetRateLimitsForTests } from "../auth/rate-limit.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { collectReport } from "../owner-control/report.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import {
  addCreditEntry,
  createCreditCustomer,
  creditReportSnapshot,
  findCreditForContact,
  markPaymentClaimed,
  recordManualReminder,
  resolveOwnerCustomer,
  voidCreditEntry,
} from "./credits.service.js";

const PASSWORD = "motdepasse123";
const NOW = new Date("2026-12-10T09:00:00Z");
const DASHBOARD = { source: "DASHBOARD" as const, name: "Awa" };

describe.skipIf(!integrationEnabled)("cahier de crédit (base réelle)", () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildServer({ restoreConnections: false }); });
  afterAll(async () => {
    setBillingEnforcedForTests(false);
    await app.close();
    await disconnectTestDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    resetRateLimitsForTests();
    setBillingEnforcedForTests(false);
  });

  let loginCounter = 0;
  async function login(email: string) {
    loginCounter += 1;
    const response = await app.inject({ method: "POST", url: "/login", headers: { "x-forwarded-for": `10.1.0.${loginCounter}` }, payload: { email, password: PASSWORD } });
    return { authorization: `Bearer ${response.json().token as string}` };
  }

  async function setup(role: "ADMIN" | "AGENT" = "ADMIN") {
    const email = `credit-${role.toLowerCase()}-${loginCounter}@example.com`;
    const { organization } = await createTestOrganization("Boutique Awa", { email, password: PASSWORD, role });
    return { organization, headers: await login(email), base: `/organizations/${organization.id}/credits` };
  }

  describe("lignes du cahier", () => {
    it("dette, paiement partiel, paiement trop élevé refusé, annulation", async () => {
      const { organization } = await setup();
      const paul = await createCreditCustomer(organization.id, { name: "Paul", phone: "690 11 22 33" });
      expect(paul.phone).toBe("237690112233");

      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000, label: "2 sacs de riz" }, DASHBOARD, NOW);
      const partial = await addCreditEntry(organization.id, paul.id, { kind: "PAYMENT", amount: 5000 }, DASHBOARD, NOW);
      expect(partial.customer).toMatchObject({ balance: 7000, lastPaymentAt: NOW });
      expect(partial.entry).toMatchObject({ occurredOn: "2026-12-10", createdByName: "Awa", source: "DASHBOARD" });

      await expect(addCreditEntry(organization.id, paul.id, { kind: "PAYMENT", amount: 10000 }, DASHBOARD, NOW))
        .rejects.toThrow("Ce paiement (10 000 FCFA) dépasse ce que doit Paul (reste 7 000 FCFA).");

      const undone = await voidCreditEntry(organization.id, partial.entry.id, NOW);
      expect(undone.customer.balance).toBe(12000);
      await expect(voidCreditEntry(organization.id, partial.entry.id, NOW)).rejects.toThrow("déjà annulée");
    });

    it("refuse d'annuler une dette déjà payée (solde négatif)", async () => {
      const { organization } = await setup();
      const paul = await createCreditCustomer(organization.id, { name: "Paul" });
      const debt = await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 5000 }, DASHBOARD, NOW);
      await addCreditEntry(organization.id, paul.id, { kind: "PAYMENT", amount: 5000 }, DASHBOARD, NOW);
      await expect(voidCreditEntry(organization.id, debt.entry.id, NOW)).rejects.toThrow("solde négatif");
    });

    it("deux paiements en même temps ne dépassent jamais le solde", async () => {
      const { organization } = await setup();
      const paul = await createCreditCustomer(organization.id, { name: "Paul" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 10000 }, DASHBOARD, NOW);
      const results = await Promise.allSettled([
        addCreditEntry(organization.id, paul.id, { kind: "PAYMENT", amount: 8000 }, DASHBOARD, NOW),
        addCreditEntry(organization.id, paul.id, { kind: "PAYMENT", amount: 8000 }, DASHBOARD, NOW),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect((await prisma.creditCustomer.findUniqueOrThrow({ where: { id: paul.id } })).balance).toBe(2000);
    });
  });

  describe("agent client", () => {
    it("retrouve la fiche par numéro exact et la relie au contact ; jamais par nom", async () => {
      const { organization } = await setup();
      expect(await findCreditForContact(organization.id, "x", "237690112233@s.whatsapp.net")).toBeNull();
      const paul = await createCreditCustomer(organization.id, { name: "Paul", phone: "690112233" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000, dueOn: "2026-12-20" }, DASHBOARD, NOW);
      const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: "237690112233@s.whatsapp.net", displayName: "Paul" } });

      expect(await findCreditForContact(organization.id, contact.id, contact.whatsappJid)).toMatchObject({ found: true, balance: 12000, dueOn: "2026-12-20" });
      expect((await prisma.creditCustomer.findUniqueOrThrow({ where: { id: paul.id } })).contactId).toBe(contact.id);

      const stranger = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: "237699999999@s.whatsapp.net", displayName: "Paul" } });
      expect(await findCreditForContact(organization.id, stranger.id, stranger.whatsappJid)).toEqual({ found: false });
    });

    it("« j'ai payé » : pause des rappels et paiement à vérifier", async () => {
      const { organization } = await setup();
      const paul = await createCreditCustomer(organization.id, { name: "Paul" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 3000 }, DASHBOARD, NOW);
      expect(await markPaymentClaimed(organization.id, paul.id, null, NOW)).toBe(true);
      expect((await prisma.creditCustomer.findUniqueOrThrow({ where: { id: paul.id } })).paymentClaimedAt).toEqual(NOW);
    });
  });

  describe("rappel envoyé depuis le téléphone", () => {
    it("compte comme un rappel, une seule fois, et atteint le plafond", async () => {
      const { organization } = await setup();
      await prisma.creditSettings.create({ data: { organizationId: organization.id, maxReminders: 2 } });
      const paul = await createCreditCustomer(organization.id, { name: "Paul", phone: "690112233" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000 }, DASHBOARD, NOW);

      expect(await recordManualReminder(organization.id, paul.id, 1, NOW)).toEqual({ recorded: true });
      expect(await recordManualReminder(organization.id, paul.id, 1, NOW)).toEqual({ recorded: false });
      expect(await recordManualReminder(organization.id, paul.id, 2, NOW)).toEqual({ recorded: true });
      const fiche = await prisma.creditCustomer.findUniqueOrThrow({ where: { id: paul.id } });
      expect(fiche).toMatchObject({ reminderCount: 2, lastReminderAt: NOW, maxReachedAt: NOW });
      expect(await prisma.creditReminder.count({ where: { customerId: paul.id, manual: true } })).toBe(2);
    });
  });

  describe("bilan et commandes du propriétaire", () => {
    it("résumé de la période et recherche par nom", async () => {
      const { organization } = await setup();
      expect(await creditReportSnapshot(organization.id, new Date(0), NOW)).toBeNull();
      const paul = await createCreditCustomer(organization.id, { name: "Paul Mbarga" });
      const pauline = await createCreditCustomer(organization.id, { name: "Pauline" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000 }, DASHBOARD, NOW);
      await addCreditEntry(organization.id, pauline.id, { kind: "DEBT", amount: 3000 }, DASHBOARD, NOW);
      await prisma.creditCustomer.update({ where: { id: paul.id }, data: { maxReachedAt: NOW } });

      const snapshot = await creditReportSnapshot(organization.id, new Date(NOW.getTime() - 3600_000), new Date(NOW.getTime() + 1));
      expect(snapshot).toMatchObject({ totalOwed: 15000, customersOwing: 2, maxReached: [{ name: "Paul Mbarga", balance: 12000 }], claims: [] });

      expect(await resolveOwnerCustomer(organization.id, "paul mbarga")).toMatchObject({ kind: "one", customer: { id: paul.id } });
      expect(await resolveOwnerCustomer(organization.id, "Paul")).toMatchObject({ kind: "many" });
      expect(await resolveOwnerCustomer(organization.id, "Mbarga")).toMatchObject({ kind: "one" });
      expect(await resolveOwnerCustomer(organization.id, "Jean")).toEqual({ kind: "none" });
    });
  });

  describe("bilan du soir", () => {
    it("compte les rappels partis après le bilan d'hier", async () => {
      const { organization } = await setup();
      const paul = await createCreditCustomer(organization.id, { name: "Paul" });
      await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000 }, DASHBOARD, NOW);
      // Rappel parti hier à 21 h (Douala), après le bilan de 20 h.
      await prisma.creditReminder.create({ data: { organizationId: organization.id, customerId: paul.id, number: 1, amount: 12000, text: "…", sentAt: new Date("2026-12-09T20:00:00Z") } });
      const evening = new Date("2026-12-10T19:00:00Z");
      expect((await collectReport(organization.id, 1, evening)).credit).toMatchObject({ remindersSent: 0 });
      const withSince = await collectReport(organization.id, 1, evening, { creditSince: new Date("2026-12-09T19:00:00Z") });
      expect(withSince.credit).toMatchObject({ remindersSent: 1, sinceLastReport: true, totalOwed: 12000 });
    });
  });

  describe("API", () => {
    it("crée, liste, cherche, note et annule depuis le tableau de bord", async () => {
      const { headers, base } = await setup();
      const created = await app.inject({ method: "POST", url: `${base}/customers`, headers, payload: { name: "Paul", phone: "690112233" } });
      expect(created.statusCode).toBe(200);
      const id = created.json().customer.id as string;
      expect((await app.inject({ method: "POST", url: `${base}/customers`, headers, payload: { name: "Autre", phone: "+237 690 11 22 33" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: `${base}/customers`, headers, payload: { name: "X", extra: 1 } })).statusCode).toBe(400);

      const debt = await app.inject({ method: "POST", url: `${base}/customers/${id}/entries`, headers, payload: { kind: "DEBT", amount: 12000, label: "Riz" } });
      expect(debt.json().customer).toMatchObject({ balance: 12000, reminder: { reason: "not_linked" } });
      expect(debt.json().entries[0]).toMatchObject({ createdByName: "Propriétaire" });

      const list = await app.inject({ method: "GET", url: `${base}?search=pau`, headers });
      expect(list.json()).toMatchObject({ totals: { owed: 12000, customersOwing: 1 }, customers: [{ id }] });
      expect((await app.inject({ method: "GET", url: `${base}?search=1122`, headers })).json().customers).toHaveLength(1);
      expect((await app.inject({ method: "GET", url: `${base}?search=jean`, headers })).json().customers).toHaveLength(0);

      const preview = await app.inject({ method: "GET", url: `${base}/customers/${id}/reminder-preview`, headers });
      expect(preview.json()).toMatchObject({ number: 1, waLink: expect.stringMatching(/^https:\/\/wa\.me\/237690112233\?text=/) });
      expect((await app.inject({ method: "POST", url: `${base}/customers/${id}/reminder-sent`, headers, payload: { number: 1 } })).json()).toEqual({ recorded: true });

      expect((await app.inject({ method: "DELETE", url: `${base}/customers/${id}`, headers })).statusCode).toBe(400);
      const entryId = debt.json().entries[0].id as string;
      expect((await app.inject({ method: "POST", url: `${base}/entries/${entryId}/void`, headers })).json().customer.balance).toBe(0);
      expect((await app.inject({ method: "DELETE", url: `${base}/customers/${id}`, headers })).statusCode).toBe(200);
    });

    it("réglages : 2 jours minimum entre rappels, forfait requis pour les activer", async () => {
      const { headers, base } = await setup();
      expect((await app.inject({ method: "PUT", url: `${base}/settings`, headers, payload: { repeatEveryDays: 1 } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: `${base}/settings`, headers, payload: { maxReminders: 4, skipSundays: false } })).json()).toMatchObject({ maxReminders: 4, skipSundays: false });
      setBillingEnforcedForTests(true);
      expect((await app.inject({ method: "PUT", url: `${base}/settings`, headers, payload: { remindersEnabled: true } })).statusCode).toBe(402);
    });

    it("un employé note dettes et paiements, mais n'annule ni ne supprime", async () => {
      const { headers, base } = await setup("AGENT");
      const created = await app.inject({ method: "POST", url: `${base}/customers`, headers, payload: { name: "Paul" } });
      expect(created.statusCode).toBe(200);
      const id = created.json().customer.id as string;
      const debt = await app.inject({ method: "POST", url: `${base}/customers/${id}/entries`, headers, payload: { kind: "DEBT", amount: 500 } });
      expect(debt.statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: base, headers })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: `${base}/entries/${debt.json().entries[0].id}/void`, headers })).statusCode).toBe(403);
      expect((await app.inject({ method: "DELETE", url: `${base}/customers/${id}`, headers })).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: `${base}/settings`, headers, payload: { maxReminders: 2 } })).statusCode).toBe(403);
    });
  });
});
