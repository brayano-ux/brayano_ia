import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests } from "../notifications/customer-message.js";
import { changeOrderStatus } from "../orders/delivery.service.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { buildMorningDigestText, hasDigestContent, isDigestDue, runMorningDigests } from "../owner-control/morning-digest.job.js";
import { alertOwnerOnWhatsApp, setOwnerAlertPauseForTests } from "../owner-control/owner-alerts.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";
import { buildAppointmentUpdateText, parseReminderReply, tryHandleReminderReply } from "./appointment-messages.js";
import { buildSameDayReminderText, isSameDayReminderDue, runAppointmentReminders } from "./appointment-reminders.job.js";
import { createManualAppointment, DEFAULT_WORKING_HOURS, updateAppointment } from "./appointments.service.js";

/** Jeudi 10 décembre 2026, 10 h à Douala. */
const NOW = new Date("2026-12-10T09:00:00Z");
const HOUR = 3600_000;
const TZ = "Africa/Douala";
const OWNER = "237690111222";
const CLIENT = "237690112233";

describe("prévenir le client et le propriétaire : règles", () => {
  it("comprend OUI / ANNULER au rappel, et rien d'autre", () => {
    for (const text of ["OUI", "oui merci", "Ok", "d'accord", "Je confirme !", "👍"]) expect(parseReminderReply(text)).toBe("confirm");
    for (const text of ["ANNULER", "annule svp", "j'annule", "Je veux annuler mon rendez-vous"]) expect(parseReminderReply(text)).toBe("cancel");
    for (const text of ["oui mais je serai en retard de 30 minutes", "non", "vous avez des sacs ?", "", null]) expect(parseReminderReply(text)).toBeNull();
  });

  it("textes au client : noté, déplacé, annulé", () => {
    const base = { name: "Awa Ngono", business: "Salon Belle", startsAt: new Date("2026-12-11T09:00:00Z"), timezone: TZ, service: "tresses", remindersEnabled: true };
    expect(buildAppointmentUpdateText({ ...base, change: "booked" })).toMatch(/Bonjour Awa, votre rendez-vous chez \*Salon Belle\* est noté : \*.*10:00\*/);
    const moved = buildAppointmentUpdateText({ ...base, change: "moved", previousStartsAt: new Date("2026-12-11T08:00:00Z") });
    expect(moved).toContain("déplacé");
    expect(moved).toContain("au lieu de");
    expect(buildAppointmentUpdateText({ ...base, change: "cancelled" })).toContain("est annulé");
  });

  it("rappel du jour : environ 2 h avant, pas juste après celui de la veille", () => {
    const createdAt = new Date(NOW.getTime() - 48 * HOUR);
    const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
    expect(isSameDayReminderDue({ startsAt: at(2), createdAt, reminderSentAt: at(-20) }, NOW, TZ)).toBe(true);
    expect(isSameDayReminderDue({ startsAt: at(3), createdAt, reminderSentAt: null }, NOW, TZ)).toBe(false);
    expect(isSameDayReminderDue({ startsAt: at(0.5), createdAt, reminderSentAt: null }, NOW, TZ)).toBe(false);
    expect(isSameDayReminderDue({ startsAt: at(2), createdAt, reminderSentAt: at(-1) }, NOW, TZ)).toBe(false);
    expect(isSameDayReminderDue({ startsAt: at(2), createdAt: at(-0.5), reminderSentAt: null }, NOW, TZ)).toBe(false);
    expect(buildSameDayReminderText({ name: "Awa", business: "Salon Belle", startsAt: at(2), timezone: TZ })).toContain("aujourd'hui à *12:00*");
  });

  it("résumé du matin : heure, contenu, et rien les jours vides", () => {
    expect(isDigestDue({ hour: 7, localTime: "07:05", today: "2026-12-10", lastDay: null })).toBe(true);
    expect(isDigestDue({ hour: 7, localTime: "07:05", today: "2026-12-10", lastDay: "2026-12-10" })).toBe(false);
    expect(isDigestDue({ hour: 7, localTime: "11:00", today: "2026-12-10", lastDay: null })).toBe(false);
    const empty = { business: "Salon Belle", today: "2026-12-10", appointments: [], deliveries: [], newOrders: 0, waiting: [], paymentsToCheck: 0 };
    expect(hasDigestContent(empty)).toBe(false);
    const text = buildMorningDigestText({
      ...empty,
      appointments: [{ time: "10:00", name: "Awa", service: "tresses", confirmed: true }],
      deliveries: [{ name: "Paul", items: "2 × Robe", status: "SHIPPED", courier: "Jean", total: 25000 }],
      newOrders: 1,
      waiting: [{ name: "Marie", phone: CLIENT }],
    });
    expect(text).toContain("jeudi 10 décembre");
    expect(text).toContain("10:00 — Awa (tresses) ✅");
    expect(text).toContain("en route avec Jean");
    expect(text).toContain("1 nouvelle commande à confirmer");
    expect(text).toContain("Marie");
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

describe.skipIf(!integrationEnabled)("prévenir le client et le propriétaire (base réelle)", () => {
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

  const toClient = () => sent.filter((entry) => entry.jid === `${CLIENT}@s.whatsapp.net`).map((entry) => entry.text);
  const toOwner = () => sent.filter((entry) => entry.jid === `${OWNER}@s.whatsapp.net`).map((entry) => entry.text);

  async function setup() {
    const { organization } = await createTestOrganization("Salon Belle");
    await prisma.appointmentSettings.create({ data: { organizationId: organization.id, enabled: true, workingHours: DEFAULT_WORKING_HOURS as object } });
    await prisma.managerNumber.create({ data: { organizationId: organization.id, whatsappNumber: OWNER } });
    return organization;
  }

  async function withConversation(organizationId: string) {
    const contact = await prisma.contact.create({ data: { organizationId, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Awa" } });
    return prisma.conversation.create({ data: { organizationId, contactId: contact.id, lastInboundAt: NOW } });
  }

  function instance(out: string[]): WhatsAppProvider {
    return { sendMessage: async (_jid: string, text: string) => { out.push(text); } } as unknown as WhatsAppProvider;
  }
  const incoming = (text: string): IncomingWhatsAppMessage => ({ fromJid: `${CLIENT}@s.whatsapp.net`, text, externalId: `m-${text}`, timestamp: NOW } as unknown as IncomingWhatsAppMessage);

  it("rendez-vous dicté sans numéro : l'agent demande le numéro, puis prévient le client (conversation créée)", async () => {
    const organization = await setup();
    const ask = (text: string) => answerOwnerMessage(organization.id, `${OWNER}@s.whatsapp.net`, text, NOW, `${OWNER}@s.whatsapp.net`);
    scriptInterpreter([{ actions: [{ type: "book_appointment", customer: "Awa", date: "2026-12-11", time: "10:00", phone: null, service: null }], message: null }]);
    const answer = await ask("mets Awa demain à 10h");
    expect(answer).toContain("Rendez-vous noté");
    expect(answer).toContain("Quel est le numéro WhatsApp de Awa");
    expect(toClient()).toHaveLength(0);

    scriptInterpreter([{ actions: [{ type: "set_appointment_phone", customer: "Awa", phone: "690112233" }], message: null }]);
    const linked = await ask("690112233");
    expect(linked).toContain("Numéro de *Awa* enregistré");
    expect(linked).toContain("prévenu sur WhatsApp");
    expect(toClient()[0]).toContain("est noté");
    const appointment = await prisma.appointment.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(appointment.contactJid).toBe(`${CLIENT}@s.whatsapp.net`);
    expect(appointment.conversationId).not.toBeNull();
    // Le message est dans la conversation du client (boîte de réception), et ne déclenche pas de relance.
    const message = await prisma.message.findFirstOrThrow({ where: { conversationId: appointment.conversationId! } });
    expect((message.aiMeta as { kind: string }).kind).toBe("appointment_update");
  });

  it("tableau de bord : rendez-vous créé avec numéro → client prévenu ; annulé → client prévenu", async () => {
    const organization = await setup();
    // Un jour de semaine à venir : le tableau de bord refuse un créneau passé (une date fixe finit toujours par l'être).
    const day = new Date(Date.now() + 3 * 24 * HOUR);
    while (day.getUTCDay() === 0 || day.getUTCDay() === 6) day.setUTCDate(day.getUTCDate() + 1);
    const created = await createManualAppointment(organization.id, { date: day.toISOString().slice(0, 10), time: "10:00", contactName: "Awa", contactPhone: "690112233" });
    expect(created.customerNotified).toBe(true);
    expect(toClient()[0]).toContain("est noté");
    const cancelled = await updateAppointment(organization.id, created.id, { status: "CANCELLED" });
    expect(cancelled.customerNotified).toBe(true);
    expect(toClient()[1]).toContain("est annulé");
  });

  it("rappel la veille puis « OUI » : confirmé ; un « oui » à autre chose ne confirme rien", async () => {
    const organization = await setup();
    const conversation = await withConversation(organization.id);
    const appointment = await prisma.appointment.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Awa", startsAt: new Date(NOW.getTime() + 24 * HOUR), endsAt: new Date(NOW.getTime() + 24.5 * HOUR), createdAt: new Date(NOW.getTime() - 72 * HOUR) },
    });
    const run = { now: NOW, isConnected: () => true, send: async (_o: string, jid: string, text: string) => { sent.push({ jid, text }); }, sleep: async () => {}, random: () => 0 };
    expect(await runAppointmentReminders(run)).toBe(1);
    expect(toClient()[0]).toContain("Répondez *OUI*");

    const replies: string[] = [];
    const context = { organizationId: organization.id, instance: instance(replies), conversation };
    expect(await tryHandleReminderReply(context, incoming("Oui merci"), NOW)).toBe(true);
    expect(replies[0]).toContain("c'est confirmé");
    expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } })).confirmedAt).not.toBeNull();
    // Le dernier message envoyé n'est plus le rappel : « oui » est une réponse à autre chose.
    expect(await tryHandleReminderReply(context, incoming("oui"), NOW)).toBe(false);
  });

  it("« ANNULER » au rappel : rendez-vous annulé, client rassuré, propriétaire prévenu sur WhatsApp", async () => {
    const organization = await setup();
    const conversation = await withConversation(organization.id);
    const appointment = await prisma.appointment.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Awa", startsAt: new Date(NOW.getTime() + 20 * HOUR), endsAt: new Date(NOW.getTime() + 20.5 * HOUR), reminderSentAt: NOW },
    });
    await prisma.message.create({ data: { conversationId: conversation.id, direction: "OUTBOUND", author: "HUMAN", type: "TEXT", content: "rappel", aiMeta: { kind: "appointment_reminder" } } });
    const replies: string[] = [];
    expect(await tryHandleReminderReply({ organizationId: organization.id, instance: instance(replies), conversation }, incoming("ANNULER"), NOW)).toBe(true);
    expect(replies[0]).toContain("est annulé");
    expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } })).status).toBe("CANCELLED");
    await vi.waitFor(() => expect(toOwner().join("\n")).toContain("Rendez-vous annulé par Awa"));
  });

  it("rappel du jour même, une seule fois, sans le réglage il ne part pas", async () => {
    const organization = await setup();
    const conversation = await withConversation(organization.id);
    await prisma.appointment.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Awa", startsAt: new Date(NOW.getTime() + 2 * HOUR), endsAt: new Date(NOW.getTime() + 2.5 * HOUR), createdAt: new Date(NOW.getTime() - 72 * HOUR), reminderSentAt: new Date(NOW.getTime() - 22 * HOUR) },
    });
    const run = { now: NOW, isConnected: () => true, send: async (_o: string, jid: string, text: string) => { sent.push({ jid, text }); }, sleep: async () => {}, random: () => 0 };
    await prisma.appointmentSettings.update({ where: { organizationId: organization.id }, data: { sameDayReminder: false } });
    expect(await runAppointmentReminders(run)).toBe(0);
    await prisma.appointmentSettings.update({ where: { organizationId: organization.id }, data: { sameDayReminder: true } });
    expect(await runAppointmentReminders(run)).toBe(1);
    expect(toClient()[0]).toContain("aujourd'hui à *12:00*");
    expect(await runAppointmentReminders(run)).toBe(0);
  });

  it("commande annulée par le propriétaire : le client est prévenu", async () => {
    const organization = await setup();
    const conversation = await withConversation(organization.id);
    const order = await prisma.order.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, customerName: "Awa", deliveryAddress: "Akwa", items: [{ quantity: 2, name: "Robe" }], status: "CONFIRMED" },
    });
    const result = await changeOrderStatus(organization.id, order.id, { status: "CANCELLED" }, NOW);
    expect(result.customerNotified).toBe(true);
    expect(toClient()[0]).toContain("a été annulée");
    expect(toClient()[0]).toContain("2 × Robe");
  });

  it("alertes WhatsApp au propriétaire : à ses numéros de gestion, coupables dans les réglages", async () => {
    const organization = await setup();
    expect(await alertOwnerOnWhatsApp(organization.id, "🛍️ Nouvelle commande de Paul")).toBe(1);
    expect(toOwner()).toEqual(["🛍️ Nouvelle commande de Paul"]);
    await prisma.ownerControlSettings.create({ data: { organizationId: organization.id, ownerAlertsEnabled: false } });
    expect(await alertOwnerOnWhatsApp(organization.id, "autre")).toBe(0);
  });

  it("résumé du matin : rendez-vous, livraisons et clients qui attendent, une fois par jour", async () => {
    const organization = await setup();
    const conversation = await withConversation(organization.id);
    const morning = new Date("2026-12-10T06:30:00Z"); // 7 h 30 à Douala
    await prisma.appointment.create({
      data: { organizationId: organization.id, conversationId: conversation.id, contactName: "Awa", service: "tresses", startsAt: new Date("2026-12-10T09:00:00Z"), endsAt: new Date("2026-12-10T09:30:00Z"), confirmedAt: morning },
    });
    await prisma.order.create({ data: { organizationId: organization.id, customerName: "Paul", deliveryAddress: "Akwa", items: [{ quantity: 1, name: "Sac" }], status: "CONFIRMED" } });
    await prisma.conversation.update({ where: { id: conversation.id }, data: { status: "HUMAN_HANDOFF" } });

    const deps = { now: morning, isConnected: () => true, send: async (_o: string, jid: string, text: string) => { sent.push({ jid, text }); }, sleep: async () => {} };
    expect(await runMorningDigests(deps)).toBe(1);
    const text = toOwner()[0]!;
    expect(text).toContain("10:00 — Awa (tresses) ✅");
    expect(text).toContain("Paul — 1 × Sac");
    expect(text).toContain("Clients qui attendent votre réponse (1)");
    expect(await runMorningDigests(deps)).toBe(0);
  });
});
