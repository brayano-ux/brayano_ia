import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../database/client.js";
import {
  aiReply, createTestOrganization, deliver, disconnectTestDatabase, FakeWhatsApp, inbound, installScriptedAi, integrationEnabled, resetDatabase,
} from "../test-support/integration.js";
import { addCreditEntry, createCreditCustomer } from "./credits.service.js";

const PAUL = "237690112233";

describe.skipIf(!integrationEnabled)("agent client et cahier de crédit (base réelle)", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup() {
    const { organization } = await createTestOrganization("Boutique Awa");
    const paul = await createCreditCustomer(organization.id, { name: "Paul", phone: PAUL });
    await addCreditEntry(organization.id, paul.id, { kind: "DEBT", amount: 12000, dueOn: "2026-12-20" }, { source: "DASHBOARD" });
    return { organization, paul };
  }

  it("l'agent connaît la dette de CE client, et « j'ai payé » met les rappels en pause", async () => {
    const { organization, paul } = await setup();
    const calls = installScriptedAi([aiReply({ reply: "Merci ! Le responsable va vérifier votre paiement.", debtPaymentClaimed: true })]);
    const whatsapp = new FakeWhatsApp();

    await deliver(organization.id, whatsapp, inbound(PAUL, "Bonsoir, j'ai payé ma dette par OM"));

    expect(calls[0]!.systemPrompt).toContain("ce client doit actuellement 12 000 FCFA");
    const fiche = await prisma.creditCustomer.findUniqueOrThrow({ where: { id: paul.id } });
    expect(fiche.paymentClaimedAt).not.toBeNull();
    expect(fiche.contactId).not.toBeNull();
    const reply = await prisma.message.findFirstOrThrow({ where: { direction: "OUTBOUND", author: "AI" }, orderBy: { createdAt: "desc" } });
    expect(reply.aiMeta).toMatchObject({ creditShown: true, debtPaymentClaimed: true });
  });

  it("un autre numéro : l'agent ne sait pas, et ne doit jamais dire « vous ne devez rien »", async () => {
    const { organization } = await setup();
    const calls = installScriptedAi([
      aiReply({ reply: "Vous ne nous devez plus rien 😊" }),
      aiReply({ reply: "Le responsable va vérifier votre compte et vous répondre." }),
    ]);
    const whatsapp = new FakeWhatsApp();

    await deliver(organization.id, whatsapp, inbound("237655000001", "Je vous dois combien ?"));

    expect(calls[0]!.systemPrompt).toContain("aucun compte crédit n'est relié à ce numéro");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.systemPrompt).toContain("Ne déclare jamais une dette réglée ni effacée");
    expect(whatsapp.sent.map((message) => message.text).join("\n")).not.toContain("devez plus rien");
  });

  it("sans cahier de crédit, rien ne change dans le prompt", async () => {
    const { organization } = await createTestOrganization("Salon");
    const calls = installScriptedAi([aiReply()]);
    await deliver(organization.id, new FakeWhatsApp(), inbound(PAUL, "Bonjour"));
    expect(calls[0]!.systemPrompt).not.toContain("CAHIER DE CRÉDIT");
  });
});
