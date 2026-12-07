import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AIProvider } from "../ai/ai.types.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "./commands.js";
import { isUndoRequest, readChoiceNumber } from "./credit-commands.js";

const NOW = new Date("2026-12-10T09:00:00Z");
const OWNER_JID = "237690111222@s.whatsapp.net";

function scriptInterpreter(answers: object[]) {
  const prompts: string[] = [];
  let index = 0;
  const provider: AIProvider = {
    name: "fake",
    async generateResponse(input) {
      prompts.push(input.systemPrompt);
      return { rawText: JSON.stringify(answers[Math.min(index++, answers.length - 1)]), latencyMs: 1 };
    },
    async transcribeAudio() { return ""; },
  };
  setOwnerCommandProvidersForTests([provider]);
  return prompts;
}

describe("réponses courtes", () => {
  it("reconnaît un numéro écrit ou dicté", () => {
    expect(readChoiceNumber("2")).toBe(2);
    expect(readChoiceNumber("n°2")).toBe(2);
    expect(readChoiceNumber("Le 3.")).toBe(3);
    expect(readChoiceNumber("Un.")).toBe(1);
    expect(readChoiceNumber("Deux.")).toBe(2);
    expect(readChoiceNumber("le premier")).toBe(1);
    expect(readChoiceNumber("Paul a payé 2000")).toBeNull();
  });

  it("reconnaît « annule »", () => {
    expect(isUndoRequest("Annule")).toBe(true);
    expect(isUndoRequest("annule !")).toBe(true);
    expect(isUndoRequest("annule la promo")).toBe(false);
  });
});

describe.skipIf(!integrationEnabled)("cahier de crédit par WhatsApp (base réelle)", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
  });
  afterEach(() => setOwnerCommandProvidersForTests(null));
  afterAll(async () => { await disconnectTestDatabase(); });

  const ask = (organizationId: string, text: string, at = NOW) => answerOwnerMessage(organizationId, OWNER_JID, text, at, OWNER_JID);

  it("« Paul doit 12 000 » crée le client, note la dette, puis « annule » la retire", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    const prompts = scriptInterpreter([{ actions: [{ type: "add_debt", customer: "Paul", amount: "12 000", phone: "690112233", dueOn: null, label: "riz" }], message: null }]);

    const answer = await ask(organization.id, "Paul 690112233 doit 12 000 pour le riz");
    expect(prompts[0]).toContain('"type":"add_debt"');
    expect(answer).toContain("🆕 Nouveau client dans le cahier : *Paul* (+237 6 90 11 22 33)");
    expect(answer).toContain("✅ *Paul* : +12 000 FCFA → doit *12 000 FCFA*. Écrivez « annule » si c'est une erreur.");
    const entry = await prisma.creditEntry.findFirstOrThrow();
    expect(entry).toMatchObject({ source: "WHATSAPP", createdByNumber: "237690111222", label: "riz" });

    const undone = await ask(organization.id, "annule", new Date(NOW.getTime() + 60_000));
    expect(undone).toContain("↩️ Annulé : dette de 12 000 FCFA pour *Paul*");
    expect((await prisma.creditCustomer.findFirstOrThrow()).balance).toBe(0);
  });

  it("paiement partiel, puis « annule » sans rien de récent part vers l'interpréteur", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    scriptInterpreter([
      { actions: [{ type: "add_debt", customer: "Paul", amount: 12000, phone: null }], message: null },
      { actions: [{ type: "add_payment", customer: "paul", amount: "5k" }], message: null },
      { actions: [], message: "Que voulez-vous annuler ?" },
    ]);
    await ask(organization.id, "Paul doit 12000");
    expect(await ask(organization.id, "Paul a payé 5k")).toContain("✅ *Paul* : paiement de 5 000 FCFA → doit encore *7 000 FCFA*.");
    // Une heure plus tard : trop tard pour défaire la ligne, « annule » vise sans doute autre chose.
    expect(await ask(organization.id, "annule", new Date(NOW.getTime() + 3600_000))).toBe("Que voulez-vous annuler ?");
    expect((await prisma.creditCustomer.findFirstOrThrow()).balance).toBe(7000);
  });

  it("deux clients du même nom : choix numéroté, accepté en toutes lettres", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.creditCustomer.createMany({ data: [
      { organizationId: organization.id, name: "Paul Mbarga", balance: 3000 },
      { organizationId: organization.id, name: "Paul Nkoulou", balance: 0 },
    ] });
    scriptInterpreter([{ actions: [{ type: "add_payment", customer: "Paul", amount: "tout" }], message: null }]);

    const question = await ask(organization.id, "Paul a tout payé");
    expect(question).toContain("1. *Paul Mbarga*");
    expect(question).toContain("2. *Paul Nkoulou*");
    expect(await ask(organization.id, "Un.")).toContain("*Paul Mbarga* : paiement de 3 000 FCFA → *ne doit plus rien*");
  });

  it("« annule » pendant un choix oublie la demande", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.creditCustomer.createMany({ data: [
      { organizationId: organization.id, name: "Paul A", balance: 1000 },
      { organizationId: organization.id, name: "Paul B", balance: 1000 },
    ] });
    scriptInterpreter([{ actions: [{ type: "add_payment", customer: "Paul", amount: "1000" }], message: null }]);
    await ask(organization.id, "Paul a payé 1000");
    expect(await ask(organization.id, "annule")).toBe("👍 D'accord, j'oublie cette demande.");
    expect(await prisma.creditEntry.count()).toBe(0);
  });

  it("paiement trop élevé refusé, client inconnu signalé, « qui me doit ? »", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.creditCustomer.create({ data: { organizationId: organization.id, name: "Awa", balance: 7000, maxReachedAt: NOW } });
    scriptInterpreter([
      { actions: [{ type: "add_payment", customer: "Awa", amount: "10000" }], message: null },
      { actions: [{ type: "add_payment", customer: "Jean", amount: "1000" }], message: null },
      { actions: [{ type: "list_debts" }], message: null },
    ]);
    expect(await ask(organization.id, "Awa a payé 10000")).toContain("Ce paiement (10 000 FCFA) dépasse ce que doit Awa (reste 7 000 FCFA).");
    expect(await ask(organization.id, "Jean a payé 1000")).toContain("Je ne trouve pas « Jean »");
    expect(await ask(organization.id, "qui me doit ?")).toContain("*1 client vous doit 7 000 FCFA*\n• *Awa* : 7 000 FCFA 📞 à appeler");
  });

  it("reprendre les rappels d'un client prévient si les rappels de l'entreprise sont coupés", async () => {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.creditCustomer.create({ data: { organizationId: organization.id, name: "Awa", balance: 7000, remindersPaused: true } });
    scriptInterpreter([{ actions: [{ type: "set_debt_reminders", customer: "Awa", enabled: true }], message: null }]);
    const answer = await ask(organization.id, "relance Awa");
    expect(answer).toContain("▶️ Rappels de paiement repris pour *Awa*.");
    expect(answer).toContain("Les rappels automatiques sont désactivés");
    expect((await prisma.creditCustomer.findFirstOrThrow()).remindersPaused).toBe(false);
  });
});
