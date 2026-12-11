import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests } from "../notifications/customer-message.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { buildAppointmentReminderText, isReminderDue, runAppointmentReminders } from "./appointment-reminders.job.js";
import { DEFAULT_WORKING_HOURS } from "./appointments.service.js";

/** Jeudi 10 décembre 2026, 10 h à Douala. */
const NOW = new Date("2026-12-10T09:00:00Z");
const HOUR = 3600_000;
const OWNER_JID = "237690111222@s.whatsapp.net";
const CLIENT = "237690112233";

describe("rappel de rendez-vous : règles", () => {
  const tz = "Africa/Douala";
  it("part dans les 24 h qui précèdent, pas trop tard, pas la nuit", () => {
    const createdAt = new Date(NOW.getTime() - 48 * HOUR);
    expect(isReminderDue({ startsAt: new Date(NOW.getTime() + 24 * HOUR), createdAt }, NOW, tz)).toBe(true);
    expect(isReminderDue({ startsAt: new Date(NOW.getTime() + 25 * HOUR), createdAt }, NOW, tz)).toBe(false);
    expect(isReminderDue({ startsAt: new Date(NOW.getTime() + HOUR), createdAt }, NOW, tz)).toBe(false);
    // 22 h 30 à Douala : on attend le matin.
    const night = new Date("2026-12-10T21:30:00Z");
    expect(isReminderDue({ startsAt: new Date(night.getTime() + 12 * HOUR), createdAt }, night, tz)).toBe(false);
  });

  it("pas de rappel pour un rendez-vous pris quelques heures avant", () => {
    expect(isReminderDue({ startsAt: new Date(NOW.getTime() + 8 * HOUR), createdAt: new Date(NOW.getTime() - HOUR) }, NOW, tz)).toBe(false);
  });

  it("texte clair, avec le nom, la prestation et l'heure locale", () => {
    const text = buildAppointmentReminderText({ name: "Awa", business: "Salon Belle", startsAt: new Date("2026-12-11T09:00:00Z"), timezone: tz, service: "tresses" });
    expect(text).toContain("Bonjour Awa");
    expect(text).toContain("Salon Belle");
    expect(text).toContain("(tresses)");
    expect(text).toContain("10:00");
    expect(text).toContain("Répondez *OUI*");
    expect(text).toContain("*ANNULER*");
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

describe.skipIf(!integrationEnabled)("rendez-vous : rappels et commandes WhatsApp (base réelle)", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
  });
  const toClient: string[] = [];
  beforeEach(() => {
    toClient.length = 0;
    setWhatsAppSenderForTests({ isConnected: () => true, send: async (_org, _jid, text) => { toClient.push(text); } });
  });
  afterEach(() => {
    setOwnerCommandProvidersForTests(null);
    setWhatsAppSenderForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup(options: { enabled?: boolean } = {}) {
    const { organization } = await createTestOrganization("Salon Belle");
    await prisma.appointmentSettings.create({ data: { organizationId: organization.id, enabled: options.enabled ?? true, workingHours: DEFAULT_WORKING_HOURS as object } });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Awa" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: NOW } });
    return { organization, contact, conversation };
  }

  function deps(options: { failSend?: boolean; now?: Date } = {}) {
    const sent: Array<{ jid: string; text: string }> = [];
    return {
      sent,
      deps: {
        now: options.now ?? NOW,
        isConnected: () => true,
        send: async (_organizationId: string, jid: string, text: string) => {
          if (options.failSend) throw new Error("send failed");
          sent.push({ jid, text });
        },
        sleep: async () => {},
        random: () => 0,
      },
    };
  }

  async function bookedTomorrow(organizationId: string, conversationId: string, createdAt = new Date(NOW.getTime() - 48 * HOUR)) {
    return prisma.appointment.create({
      data: {
        organizationId,
        conversationId,
        contactJid: `${CLIENT}@s.whatsapp.net`,
        contactName: "Awa",
        service: "tresses",
        startsAt: new Date("2026-12-11T09:00:00Z"),
        endsAt: new Date("2026-12-11T09:30:00Z"),
        createdAt,
      },
    });
  }

  it("envoie le rappel une seule fois et le garde dans la conversation", async () => {
    const { organization, conversation } = await setup();
    const appointment = await bookedTomorrow(organization.id, conversation.id);

    const first = deps();
    expect(await runAppointmentReminders(first.deps)).toBe(1);
    expect(first.sent[0]!.jid).toBe(`${CLIENT}@s.whatsapp.net`);
    expect(first.sent[0]!.text).toContain("Bonjour Awa");

    const again = deps();
    expect(await runAppointmentReminders(again.deps)).toBe(0);

    expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } })).reminderSentAt).not.toBeNull();
    const message = await prisma.message.findFirstOrThrow({ where: { conversationId: conversation.id, direction: "OUTBOUND" } });
    expect((message.aiMeta as { kind: string }).kind).toBe("appointment_reminder");
  });

  it("pas de rappel si l'option est coupée, si le client a dit STOP, ou si le rendez-vous est annulé", async () => {
    const { organization, contact, conversation } = await setup();
    const appointment = await bookedTomorrow(organization.id, conversation.id);

    await prisma.appointmentSettings.update({ where: { organizationId: organization.id }, data: { remindersEnabled: false } });
    expect(await runAppointmentReminders(deps().deps)).toBe(0);
    await prisma.appointmentSettings.update({ where: { organizationId: organization.id }, data: { remindersEnabled: true } });

    await prisma.appointment.update({ where: { id: appointment.id }, data: { status: "CANCELLED" } });
    expect(await runAppointmentReminders(deps().deps)).toBe(0);
    await prisma.appointment.update({ where: { id: appointment.id }, data: { status: "BOOKED" } });

    await prisma.contact.update({ where: { id: contact.id }, data: { optedOut: true } });
    const run = deps();
    expect(await runAppointmentReminders(run.deps)).toBe(0);
    expect(run.sent).toHaveLength(0);
  });

  it("si l'envoi échoue, le rappel sera retenté", async () => {
    const { organization, conversation } = await setup();
    const appointment = await bookedTomorrow(organization.id, conversation.id);
    expect(await runAppointmentReminders(deps({ failSend: true }).deps)).toBe(0);
    expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } })).reminderSentAt).toBeNull();
    expect(await runAppointmentReminders(deps().deps)).toBe(1);
  });

  const ask = (organizationId: string, text: string) => answerOwnerMessage(organizationId, OWNER_JID, text, NOW, OWNER_JID);

  it("« mets Awa demain à 10 h » : rendez-vous noté, relié à sa conversation, et Awa est prévenue", async () => {
    const { organization, conversation } = await setup();
    scriptInterpreter([{ actions: [{ type: "book_appointment", customer: "Awa", date: "2026-12-11", time: "10:00", phone: "690112233", service: null }], message: null }]);

    const answer = await ask(organization.id, "mets Awa 690112233 demain à 10h");
    expect(answer).toContain("Rendez-vous noté");
    expect(answer).toContain("prévenu sur WhatsApp");
    expect(toClient.at(-1)).toContain("est noté");
    expect(toClient.at(-1)).toContain("rappel la veille");
    const created = await prisma.appointment.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(created.startsAt.toISOString()).toBe("2026-12-11T09:00:00.000Z");
    expect(created.conversationId).toBe(conversation.id);
    expect(created.source).toBe("HUMAN");
  });

  it("créneau déjà pris : propose les plus proches, sans rien créer", async () => {
    const { organization, conversation } = await setup();
    await bookedTomorrow(organization.id, conversation.id);
    scriptInterpreter([{ actions: [{ type: "book_appointment", customer: "Paul", date: "2026-12-11", time: "10:00", phone: null, service: null }], message: null }]);

    const answer = await ask(organization.id, "rdv Paul demain 10h");
    expect(answer).toContain("pas disponible");
    expect(answer).toContain("Créneaux libres");
    expect(await prisma.appointment.count({ where: { organizationId: organization.id } })).toBe(1);
  });

  it("liste, déplace puis annule", async () => {
    const { organization, conversation } = await setup();
    const appointment = await bookedTomorrow(organization.id, conversation.id);
    await prisma.appointment.update({ where: { id: appointment.id }, data: { reminderSentAt: NOW } });

    scriptInterpreter([{ actions: [{ type: "list_appointments", date: null }], message: null }]);
    const list = await ask(organization.id, "mes rendez-vous");
    expect(list).toContain("Aujourd'hui");
    expect(list).toContain("Aucun rendez-vous.");
    expect(list).toContain("Demain");
    expect(list).toContain("10:00 — *Awa* (tresses)");

    scriptInterpreter([{ actions: [{ type: "move_appointment", customer: "awa", fromDate: null, date: "2026-12-11", time: "11:00" }], message: null }]);
    expect(await ask(organization.id, "déplace Awa à 11h")).toContain("Le client a été prévenu");
    expect(toClient.at(-1)).toContain("déplacé");
    expect(toClient.at(-1)).toContain("11:00");
    const moved = await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } });
    expect(moved.startsAt.toISOString()).toBe("2026-12-11T10:00:00.000Z");
    expect(moved.reminderSentAt).toBeNull();

    scriptInterpreter([{ actions: [{ type: "cancel_appointment", customer: "Awa", date: null }], message: null }]);
    expect(await ask(organization.id, "annule le rdv de Awa")).toContain("annulé");
    expect(toClient.at(-1)).toContain("est annulé");
    expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointment.id } })).status).toBe("CANCELLED");

    scriptInterpreter([{ actions: [{ type: "cancel_appointment", customer: "Awa", date: null }], message: null }]);
    expect(await ask(organization.id, "annule le rdv de Awa")).toContain("aucun rendez-vous");
  });

  it("agenda désactivé : explique comment l'activer", async () => {
    const { organization } = await setup({ enabled: false });
    scriptInterpreter([{ actions: [{ type: "list_appointments", date: null }], message: null }]);
    expect(await ask(organization.id, "mes rendez-vous")).toContain("n'est pas activé");
  });
});
