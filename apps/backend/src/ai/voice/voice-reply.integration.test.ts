import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../app.js";
import { resetRateLimitsForTests } from "../../auth/rate-limit.js";
import { setBillingEnforcedForTests } from "../../billing/subscription.service.js";
import { prisma } from "../../database/client.js";
import { setAiOrchestratorForTests } from "../ai.factory.js";
import {
  aiReply, createTestOrganization, deliver, disconnectTestDatabase, FakeWhatsApp, inbound, installScriptedAi, integrationEnabled, resetDatabase,
} from "../../test-support/integration.js";
import { setSpeechSynthesizerForTests } from "./speech-synthesis.js";
import { setVoiceEncoderForTests } from "./voice-encoding.js";

const CLIENT = "237690445566";
const PASSWORD = "motdepasse123";
const voiceMessage = () => inbound(CLIENT, "[Audio à transcrire]", { audio: { data: Buffer.from("ogg"), mimeType: "audio/ogg" } });

describe.skipIf(!integrationEnabled)("réponses en note vocale (base réelle)", () => {
  let app: FastifyInstance;
  let synthesized: string[] = [];
  let failSynthesis = false;

  beforeAll(async () => { app = await buildServer({ restoreConnections: false }); });
  afterAll(async () => {
    setSpeechSynthesizerForTests(null);
    setVoiceEncoderForTests(null);
    setBillingEnforcedForTests(false);
    await app.close();
    await disconnectTestDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    resetRateLimitsForTests();
    setBillingEnforcedForTests(false);
    synthesized = [];
    failSynthesis = false;
    setSpeechSynthesizerForTests(async (text) => {
      if (failSynthesis) throw new Error("quota");
      synthesized.push(text);
      return { pcm: Buffer.alloc(48_000 * 3), sampleRate: 24_000 };
    });
    setVoiceEncoderForTests(async (pcm, sampleRate) => ({ audio: Buffer.from("OggS-fake"), seconds: Math.round(pcm.length / 2 / sampleRate) }));
  });
  afterEach(() => { setAiOrchestratorForTests(null); });

  async function organizationWithVoice(mode: "off" | "mirror" | "always") {
    const { organization } = await createTestOrganization("Boutique Awa");
    await prisma.aiSettings.update({ where: { organizationId: organization.id }, data: { voiceReplyMode: mode } });
    return organization;
  }

  it("« mirror » : vocal reçu → réponse en vocal seul, comptée dans le plafond du jour", async () => {
    const organization = await organizationWithVoice("mirror");
    installScriptedAi([aiReply({ reply: "Oui ma sœur, la robe est disponible 😊" })]);
    const whatsapp = new FakeWhatsApp();

    await deliver(organization.id, whatsapp, voiceMessage());

    expect(whatsapp.sent.map((message) => message.kind)).toEqual(["voice"]);
    expect(whatsapp.sent[0]!.seconds).toBe(3);
    expect(synthesized).toEqual(["Oui ma sœur, la robe est disponible."]);
    const reply = await prisma.message.findFirstOrThrow({ where: { direction: "OUTBOUND", author: "AI" } });
    expect(reply.aiMeta).toMatchObject({ voiceNote: true });
    expect(reply.content).toContain("la robe est disponible");
    const usage = await prisma.voiceNoteUsage.findMany({ where: { organizationId: organization.id } });
    expect(usage.map((row) => row.count)).toEqual([1]);
  });

  it("un prix dans la réponse : le vocal, puis le texte écrit", async () => {
    const organization = await organizationWithVoice("mirror");
    installScriptedAi([aiReply({ reply: "La robe coûte 12 500 FCFA." })]);
    const whatsapp = new FakeWhatsApp();

    await deliver(organization.id, whatsapp, voiceMessage());

    expect(whatsapp.sent.map((message) => message.kind)).toEqual(["voice", "text"]);
    expect(whatsapp.sent[1]!.text).toContain("12 500 FCFA");
    expect(synthesized[0]).toContain("francs CFA");
  });

  it("« mirror » et message écrit : réponse écrite ; « always » : vocal même pour un message écrit", async () => {
    const mirror = await organizationWithVoice("mirror");
    installScriptedAi([aiReply({ reply: "Bonjour, bienvenue !" })]);
    const first = new FakeWhatsApp();
    await deliver(mirror.id, first, inbound(CLIENT, "Bonjour"));
    expect(first.sent.map((message) => message.kind)).toEqual(["text"]);

    const always = await organizationWithVoice("always");
    const second = new FakeWhatsApp();
    await deliver(always.id, second, inbound("237690445577", "Bonjour"));
    expect(second.sent.map((message) => message.kind)).toEqual(["voice"]);
  });

  it("voix en panne ou plafond atteint : la réponse part par écrit, sans rien consommer", async () => {
    const organization = await organizationWithVoice("always");
    installScriptedAi([aiReply({ reply: "Bonjour, bienvenue !" })]);
    failSynthesis = true;
    const whatsapp = new FakeWhatsApp();
    await deliver(organization.id, whatsapp, inbound(CLIENT, "Bonjour"));
    expect(whatsapp.sent.map((message) => message.kind)).toEqual(["text"]);
    expect((await prisma.voiceNoteUsage.findFirst())?.count ?? 0).toBe(0);

    failSynthesis = false;
    await prisma.voiceNoteUsage.updateMany({ data: { count: 100_000 } });
    const capped = new FakeWhatsApp();
    await deliver(organization.id, capped, inbound(CLIENT, "Vous êtes là ?"));
    expect(capped.sent.map((message) => message.kind)).toEqual(["text"]);
  });

  it("vocal incompris : l'agent répond quand même et demande de répéter", async () => {
    const organization = await organizationWithVoice("off");
    const calls: string[] = [];
    setAiOrchestratorForTests({
      async getReply(_conversationId: string, systemPrompt: string, history) {
        calls.push(history.map((entry) => entry.content).join("\n"));
        expect(systemPrompt).toContain("[Note vocale inaudible]");
        return aiReply({ reply: "Pardon, je n'ai pas bien entendu. Pouvez-vous répéter ou l'écrire ?" });
      },
      async transcribeAudio() { return ""; },
    });
    const whatsapp = new FakeWhatsApp();

    await deliver(organization.id, whatsapp, voiceMessage());

    expect(calls[0]).toContain("[Note vocale inaudible]");
    expect(whatsapp.sent.map((message) => message.text)).toEqual(["Pardon, je n'ai pas bien entendu. Pouvez-vous répéter ou l'écrire ?"]);
  });

  it("réglage et essai depuis le tableau de bord, refusés sans le forfait", async () => {
    const email = "awa@example.com";
    const { organization } = await createTestOrganization("Boutique Awa", { email, password: PASSWORD });
    const login = await app.inject({ method: "POST", url: "/login", headers: { "x-forwarded-for": "10.9.0.1" }, payload: { email, password: PASSWORD } });
    const headers = { authorization: `Bearer ${login.json().token as string}` };
    const base = `/organizations/${organization.id}/ai-settings`;

    const read = await app.inject({ method: "GET", url: base, headers });
    expect(read.json().voice).toEqual({ available: true, included: true });
    const saved = await app.inject({ method: "PUT", url: base, headers, payload: { voiceReplyMode: "mirror", voiceGender: "male" } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toMatchObject({ voiceReplyMode: "mirror", voiceGender: "male" });
    expect((await app.inject({ method: "PUT", url: base, headers, payload: { voiceReplyMode: "loud" } })).statusCode).toBe(400);

    const preview = await app.inject({ method: "POST", url: `${base}/voice-preview`, headers, payload: { text: "Bonjour, ici la boutique Awa." } });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers["content-type"]).toContain("audio/ogg");

    setBillingEnforcedForTests(true);
    const refused = await app.inject({ method: "PUT", url: base, headers, payload: { voiceReplyMode: "always" } });
    expect(refused.statusCode).toBe(402);
    expect(refused.json().message).toMatch(/note vocale/);
    expect((await app.inject({ method: "PUT", url: base, headers, payload: { voiceReplyMode: "off" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `${base}/voice-preview`, headers, payload: { text: "Bonjour" } })).statusCode).toBe(402);
  });
});
