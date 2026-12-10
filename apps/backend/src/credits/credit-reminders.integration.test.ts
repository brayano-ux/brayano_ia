import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { runCreditReminders } from "./credit-reminders.job.js";
import { addCreditEntry, createCreditCustomer } from "./credits.service.js";

/** Jeudi 10 décembre 2026, 10 h à Douala. */
const NOW = new Date("2026-12-10T09:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 3600_000);
const DASHBOARD = { source: "DASHBOARD" as const };

function makeDeps(options: { connected?: boolean; failSend?: boolean; now?: Date } = {}) {
  const sent: Array<{ organizationId: string; jid: string; text: string }> = [];
  return {
    sent,
    deps: {
      now: options.now ?? NOW,
      isConnected: () => options.connected ?? true,
      send: async (organizationId: string, jid: string, text: string) => {
        if (options.failSend) throw new Error("send failed");
        sent.push({ organizationId, jid, text });
      },
      sleep: async () => {},
      random: () => 0,
    },
  };
}

describe.skipIf(!integrationEnabled)("rappels automatiques du cahier de crédit (base réelle)", () => {
  beforeEach(async () => {
    await resetDatabase();
    setBillingEnforcedForTests(false);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  /** Un client qui doit depuis 10 jours, qui a déjà écrit il y a 5 jours. */
  async function debtor(options: { number?: string; balance?: number; wrote?: boolean; handoff?: boolean; lastMessageAgoMs?: number } = {}) {
    const organization = (await prisma.organization.findFirst()) ?? (await createTestOrganization("Boutique Awa")).organization;
    await prisma.creditSettings.upsert({ where: { organizationId: organization.id }, create: { organizationId: organization.id, remindersEnabled: true }, update: {} });
    await prisma.whatsAppAccount.upsert({
      where: { id: organization.id },
      create: { id: organization.id, organizationId: organization.id, phoneNumber: "237690000000", status: "CONNECTED", createdAt: daysAgo(60) },
      update: {},
    });
    const number = options.number ?? "237690112233";
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${number}@s.whatsapp.net` } });
    const conversation = await prisma.conversation.create({
      data: {
        organizationId: organization.id,
        contactId: contact.id,
        lastInboundAt: options.wrote === false ? null : daysAgo(5),
        ...(options.handoff ? { status: "HUMAN_HANDOFF" as const, aiEnabled: false } : {}),
      },
    });
    // Reprise en main toute récente (par rapport à NOW).
    if (options.handoff) await prisma.$executeRaw`UPDATE conversations SET updated_at = ${new Date(NOW.getTime() - 3600_000)} WHERE id = ${conversation.id}`;
    await prisma.message.create({
      data: { conversationId: conversation.id, direction: "INBOUND", author: "CONTACT", type: "TEXT", content: "Bonjour", createdAt: new Date(NOW.getTime() - (options.lastMessageAgoMs ?? 5 * 24 * 3600_000)) },
    });
    const customer = await createCreditCustomer(organization.id, { name: `Client ${number}`, phone: number });
    await addCreditEntry(organization.id, customer.id, { kind: "DEBT", amount: options.balance ?? 12000 }, DASHBOARD, daysAgo(10));
    return { organization, contact, conversation, customer };
  }

  it("envoie le premier rappel, l'enregistre dans la conversation et ne le renvoie pas", async () => {
    const { customer, conversation } = await debtor();
    const { sent, deps } = makeDeps();

    expect(await runCreditReminders(deps)).toMatchObject({ sent: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.jid).toBe("237690112233@s.whatsapp.net");
    expect(sent[0]!.text).toContain("12 000 FCFA");
    expect(sent[0]!.text).not.toContain("Client");

    const fiche = await prisma.creditCustomer.findUniqueOrThrow({ where: { id: customer.id } });
    expect(fiche).toMatchObject({ reminderCount: 1, lastReminderAt: NOW });
    const message = await prisma.message.findFirstOrThrow({ where: { conversationId: conversation.id, direction: "OUTBOUND" } });
    expect(message).toMatchObject({ author: "HUMAN", aiMeta: { kind: "credit_reminder", number: 1 } });
    expect(await prisma.creditReminder.count({ where: { customerId: customer.id, manual: false } })).toBe(1);

    expect((await runCreditReminders(makeDeps().deps)).sent).toBe(0);
  });

  it("n'écrit pas à qui n'a jamais écrit, ni pendant une reprise en main, ni juste après un message", async () => {
    await debtor({ number: "237690000001", wrote: false });
    await debtor({ number: "237690000002", handoff: true, lastMessageAgoMs: 3 * 3600_000 });
    await debtor({ number: "237690000003", lastMessageAgoMs: 30 * 60_000 });
    const { sent, deps } = makeDeps();
    await runCreditReminders(deps);
    expect(sent).toHaveLength(0);
  });

  it("une reprise en main de plus de 24 h n'empêche plus le rappel", async () => {
    const { conversation } = await debtor({ handoff: true });
    await prisma.$executeRaw`UPDATE conversations SET updated_at = ${daysAgo(3)} WHERE id = ${conversation.id}`;
    const { sent, deps } = makeDeps();
    await runCreditReminders(deps);
    expect(sent).toHaveLength(1);
  });

  it("rien quand WhatsApp est déconnecté, hors forfait ou un dimanche", async () => {
    await debtor();
    const disconnected = makeDeps({ connected: false });
    await runCreditReminders(disconnected.deps);
    expect(disconnected.sent).toHaveLength(0);

    const sunday = makeDeps({ now: new Date("2026-12-13T09:00:00Z") });
    await runCreditReminders(sunday.deps);
    expect(sunday.sent).toHaveLength(0);

    setBillingEnforcedForTests(true);
    const noPlan = makeDeps();
    await runCreditReminders(noPlan.deps);
    expect(noPlan.sent).toHaveLength(0);
  });

  it("au plus 5 rappels par passage et par entreprise", async () => {
    for (let index = 0; index < 7; index += 1) await debtor({ number: `23769000001${index}` });
    const { sent, deps } = makeDeps();
    expect((await runCreditReminders(deps)).sent).toBe(5);
    expect(sent).toHaveLength(5);
  });

  it("un envoi raté rend la réservation : le rappel repartira", async () => {
    const { customer } = await debtor();
    const failing = makeDeps({ failSend: true });
    expect((await runCreditReminders(failing.deps)).sent).toBe(0);
    expect(await prisma.creditCustomer.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({ reminderCount: 0, lastReminderAt: null });
    const retry = makeDeps();
    expect((await runCreditReminders(retry.deps)).sent).toBe(1);
  });

  it("le dernier rappel marque la fiche « à appeler »", async () => {
    const { customer } = await debtor();
    await prisma.creditCustomer.update({ where: { id: customer.id }, data: { reminderCount: 2, lastReminderAt: daysAgo(8) } });
    await runCreditReminders(makeDeps().deps);
    expect(await prisma.creditCustomer.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({ reminderCount: 3, maxReachedAt: NOW });
  });
});
