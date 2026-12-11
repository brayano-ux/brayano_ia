import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AIProvider } from "../ai/ai.types.js";
import { buildServer } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { answerOwnerMessage, resetOwnerCommandStateForTests, setOwnerCommandProvidersForTests } from "../owner-control/commands.js";
import { findProductIdForSentImage } from "../products/sent-product-images.service.js";
import { createPromoCode } from "../promos/promos.service.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import type { WhatsAppStatusContent } from "../whatsapp/whatsapp.types.js";
import {
  STATUS_LIMITS,
  buildProductStatusText,
  buildPromoStatusText,
  cancelStatusPost,
  listStatusPosts,
  postStatusNow,
  queueProductStatus,
  runStatusPosts,
  setStatusDepsForTests,
  updateStatusSettings,
  type StatusDeps,
} from "./status.service.js";

const NOW = new Date("2026-12-10T09:00:00Z"); // 10 h à Douala
const MINUTE = 60_000;
const at = (minutes: number) => new Date(NOW.getTime() + minutes * MINUTE);
const OWNER = "237690111222";
const ROBE = "11111111-1111-4111-8111-111111111111";
const PASSWORD = "motdepasse123";

describe("statut WhatsApp : textes", () => {
  it("nouveau produit : nom, prix, description courte, invitation à commander", () => {
    const text = buildProductStatusText({ name: "Robe rouge", price: "12 500 FCFA", description: "Robe en wax, coupe droite, tailles S à XL." }, "https://shop.example/boutique-awa");
    expect(text).toBe("🆕 *Nouveau* : Robe rouge\n💰 12 500 FCFA\nRobe en wax, coupe droite, tailles S à XL.\n👉 Répondez à ce statut pour commander, ou sur notre boutique : https://shop.example/boutique-awa");
    const long = buildProductStatusText({ name: "Sac", price: null, description: "mot ".repeat(80) }, null);
    expect(long.split("\n")[1]!.length).toBeLessThanOrEqual(160);
    expect(long.split("\n")[1]).toMatch(/…$/);
    expect(long.endsWith("👉 Répondez à ce statut pour commander.")).toBe(true);
  });

  it("code promo : réduction, minimum, date de fin", () => {
    expect(buildPromoStatusText({ code: "NOEL10", percentOff: 10, amountOff: null, minTotal: 20_000, endsOn: "2026-12-31" }, null))
      .toBe("🎁 *Code promo NOEL10* : -10 % dès 20 000 FCFA d'achat\n⏳ Jusqu'au jeudi 31 décembre inclus\n👉 Donnez ce code en commandant ici sur WhatsApp.");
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

describe.skipIf(!integrationEnabled)("statut WhatsApp (base réelle)", () => {
  const posted: Array<{ organizationId: string; content: WhatsAppStatusContent; audience: string[] }> = [];
  let connected = true;
  const deps = (now: Date = NOW): StatusDeps => ({
    now,
    isConnected: () => connected,
    post: async (organizationId, content, audience) => {
      posted.push({ organizationId, content, audience });
      return `STATUS-${posted.length}`;
    },
  });

  beforeEach(async () => {
    await resetDatabase();
    resetOwnerCommandStateForTests();
    setBillingEnforcedForTests(false);
    posted.length = 0;
    connected = true;
    setStatusDepsForTests(deps());
  });
  afterEach(() => {
    setStatusDepsForTests(null);
    setOwnerCommandProvidersForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup() {
    const { organization, user } = await createTestOrganization("Boutique Awa", { email: "awa@example.com", password: PASSWORD });
    await prisma.managerNumber.create({ data: { organizationId: organization.id, whatsappNumber: OWNER } });
    await prisma.shopSettings.create({ data: { organizationId: organization.id, enabled: true, slug: "boutique-awa" } });
    await prisma.product.create({
      data: { id: ROBE, organizationId: organization.id, name: "Robe rouge", description: "Robe en wax.", price: "12 500 FCFA", imageUrl: "https://cdn.example.com/robe.jpg" },
    });
    await prisma.contact.createMany({
      data: [
        { organizationId: organization.id, whatsappJid: "237690000001@s.whatsapp.net", displayName: "Awa" },
        { organizationId: organization.id, whatsappJid: "98765432@lid", displayName: "Paul" },
        { organizationId: organization.id, whatsappJid: "237690000003@s.whatsapp.net", displayName: "Stop", optedOut: true },
        { organizationId: organization.id, whatsappJid: "1203630@g.us", displayName: "Groupe" },
      ],
    });
    return { organization, user };
  }
  const pending = (organizationId: string) => prisma.statusPost.findMany({ where: { organizationId, state: "PENDING" } });

  it("nouveau produit : rien tant que c'est désactivé, puis publié 10 minutes après, avec sa photo, aux bons contacts", async () => {
    const { organization } = await setup();
    expect(await queueProductStatus(organization.id, ROBE, NOW)).toBe(false);
    expect(await pending(organization.id)).toHaveLength(0);

    await updateStatusSettings(organization.id, { enabled: true });
    expect(await queueProductStatus(organization.id, ROBE, NOW)).toBe(true);
    expect(await queueProductStatus(organization.id, ROBE, NOW)).toBe(false); // une seule fois par produit
    const [post] = await pending(organization.id);
    expect(post!.scheduledAt).toEqual(at(10));

    expect(await runStatusPosts(deps(at(5)))).toBe(0);
    expect(await runStatusPosts(deps(at(11)))).toBe(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.content.imageUrl).toBe("https://cdn.example.com/robe.jpg");
    expect(posted[0]!.content.text).toContain("🆕 *Nouveau* : Robe rouge\n💰 12 500 FCFA");
    expect(posted[0]!.content.text).toContain("/boutique-awa");
    expect(posted[0]!.audience.sort()).toEqual(["237690000001@s.whatsapp.net", "98765432@lid"]);

    const sent = await prisma.statusPost.findUniqueOrThrow({ where: { id: post!.id } });
    expect(sent).toMatchObject({ state: "SENT", audience: 2, messageId: "STATUS-1" });
    // Un client qui répond au statut parle de ce produit.
    expect(await findProductIdForSentImage("STATUS-1")).toBe(ROBE);
  });

  it("garde-fous : pas la nuit, 5 par jour, abandon après 24 h, produit retiré ou en rupture", async () => {
    const { organization } = await setup();
    await updateStatusSettings(organization.id, { enabled: true });
    await queueProductStatus(organization.id, ROBE, NOW);

    expect(await runStatusPosts(deps(new Date("2026-12-10T22:00:00Z")))).toBe(0); // 23 h à Douala
    expect(await pending(organization.id)).toHaveLength(1);

    connected = false;
    expect(await runStatusPosts(deps(at(30)))).toBe(0);
    connected = true;

    await prisma.statusPost.createMany({
      data: Array.from({ length: STATUS_LIMITS.perDay }, () => ({ organizationId: organization.id, kind: "manual", text: "x", state: "SENT" as const, scheduledAt: NOW, sentAt: NOW })),
    });
    expect(await runStatusPosts(deps(at(30)))).toBe(0);
    expect(await pending(organization.id)).toHaveLength(1);

    // Le lendemain, plus d'une journée après : la nouveauté n'en est plus une.
    expect(await runStatusPosts(deps(at(25 * 60)))).toBe(0);
    const skipped = await prisma.statusPost.findFirstOrThrow({ where: { organizationId: organization.id, kind: "product" } });
    expect(skipped.state).toBe("SKIPPED");

    await prisma.statusPost.deleteMany({});
    await queueProductStatus(organization.id, ROBE, NOW);
    await prisma.product.update({ where: { id: ROBE }, data: { outOfStock: true } });
    expect(await runStatusPosts(deps(at(11)))).toBe(0);
    expect((await prisma.statusPost.findFirstOrThrow({ where: { organizationId: organization.id } })).error).toBe("Produit en rupture de stock.");
    expect(posted).toHaveLength(0);
  });

  it("nouveau code promo : publié en texte ; un code arrêté entre-temps n'est pas publié", async () => {
    const { organization } = await setup();
    await updateStatusSettings(organization.id, { enabled: true, newProducts: false });
    const promo = await createPromoCode(organization.id, { code: "noel10", percentOff: 10, endsOn: "2026-12-31" }, NOW);
    expect(promo.statusQueued).toBe(true);
    const ended = await createPromoCode(organization.id, { code: "VIP", amountOff: 2_000 }, NOW);
    await prisma.promoCode.update({ where: { id: ended.id }, data: { active: false } });
    expect(await queueProductStatus(organization.id, ROBE, NOW)).toBe(false); // nouveautés non cochées

    expect(await runStatusPosts(deps(at(3)))).toBe(1);
    expect(posted[0]!.content.imageUrl).toBeUndefined();
    expect(posted[0]!.content.text).toContain("🎁 *Code promo NOEL10* : -10 %\n⏳ Jusqu'au jeudi 31 décembre inclus");
    expect(await runStatusPosts(deps(at(10)))).toBe(0);
    const vip = await prisma.statusPost.findFirstOrThrow({ where: { promoCodeId: ended.id } });
    expect(vip).toMatchObject({ state: "SKIPPED", error: "Code promo arrêté ou terminé." });
  });

  it("publication à la demande : texte ou produit, refusée si WhatsApp est déconnecté ou la limite atteinte", async () => {
    const { organization } = await setup();
    const text = await postStatusNow(organization.id, { text: "📦 Arrivage de sacs demain matin !" }, NOW);
    expect(text).toMatchObject({ kind: "manual", state: "SENT", audience: 2 });
    expect(posted[0]!.content).toEqual({ text: "📦 Arrivage de sacs demain matin !", imageUrl: null });

    const product = await postStatusNow(organization.id, { productId: ROBE, text: "La robe de la saison 🔥" }, NOW);
    expect(product.kind).toBe("product");
    expect(posted[1]!.content).toEqual({ text: "La robe de la saison 🔥", imageUrl: "https://cdn.example.com/robe.jpg" });

    await expect(postStatusNow(organization.id, { text: "  " }, NOW)).rejects.toThrow("Écrivez un texte ou choisissez un produit");
    connected = false;
    await expect(postStatusNow(organization.id, { text: "Promo" }, NOW)).rejects.toThrow("Connectez d'abord votre WhatsApp");
    connected = true;
    for (let i = 0; i < STATUS_LIMITS.perDay - 2; i += 1) await postStatusNow(organization.id, { text: `Statut ${i}` }, NOW);
    await expect(postStatusNow(organization.id, { text: "Un de trop" }, NOW)).rejects.toThrow(`déjà publié ${STATUS_LIMITS.perDay} statuts aujourd'hui`);

    const history = await listStatusPosts(organization.id);
    expect(history.find((post) => post.kind === "product")?.productName).toBe("Robe rouge");
  });

  it("couper le statut automatique annule les publications prévues ; on peut aussi en annuler une", async () => {
    const { organization } = await setup();
    await updateStatusSettings(organization.id, { enabled: true });
    await queueProductStatus(organization.id, ROBE, NOW);
    const [post] = await pending(organization.id);
    await cancelStatusPost(organization.id, post!.id);
    await expect(cancelStatusPost(organization.id, post!.id)).rejects.toThrow("n'est plus prévue");

    await prisma.statusPost.deleteMany({});
    await queueProductStatus(organization.id, ROBE, NOW);
    await updateStatusSettings(organization.id, { enabled: false });
    expect(await pending(organization.id)).toHaveLength(0);
    expect(await runStatusPosts(deps(at(11)))).toBe(0);
  });

  it("sur WhatsApp : activer le statut automatique, publier un produit, annoncer le code promo", async () => {
    const { organization } = await setup();
    const ask = (text: string) => answerOwnerMessage(organization.id, `${OWNER}@s.whatsapp.net`, text, NOW, `${OWNER}@s.whatsapp.net`);

    scriptInterpreter([{ actions: [{ type: "set_auto_status", enabled: true }], message: null }]);
    expect(await ask("active le statut automatique")).toContain("📣 Statut automatique activé");
    expect((await prisma.statusSettings.findUniqueOrThrow({ where: { organizationId: organization.id } })).enabled).toBe(true);

    scriptInterpreter([{ actions: [{ type: "post_status", productId: ROBE, text: null }], message: null }]);
    expect(await ask("mets la robe rouge en statut")).toBe("📣 Publié sur votre statut (montré à 2 clients) : *Robe rouge*.");
    expect(posted[0]!.content.imageUrl).toBe("https://cdn.example.com/robe.jpg");

    scriptInterpreter([{ actions: [{ type: "create_promo", code: "NOEL10", percentOff: 10, amountOff: null, endsOn: "2026-12-31" }], message: null }]);
    expect(await ask("crée le code NOEL10 à -10 %")).toContain("Je le publie aussi sur votre statut WhatsApp dans 2 minutes.");

    scriptInterpreter([{ actions: [{ type: "post_status", productId: null, text: null }], message: null }]);
    expect(await ask("publie un statut")).toContain("Que voulez-vous publier ?");
  });

  describe("API", () => {
    let app: FastifyInstance;
    beforeAll(async () => { app = await buildServer({ restoreConnections: false }); });
    afterAll(async () => { await app.close(); });

    let loginCounter = 0;
    async function login(email: string) {
      loginCounter += 1;
      const response = await app.inject({ method: "POST", url: "/login", headers: { "x-forwarded-for": `10.9.0.${loginCounter}` }, payload: { email, password: PASSWORD } });
      return { authorization: `Bearer ${response.json().token as string}` };
    }

    it("réglages, publication, historique et annulation ; réservé au propriétaire", async () => {
      const { organization } = await setup();
      const base = `/organizations/${organization.id}/whatsapp-status`;
      const headers = await login("awa@example.com");

      const initial = await app.inject({ method: "GET", url: base, headers });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({ settings: { enabled: false, newProducts: true, promos: true }, posts: [], postedToday: 0, limits: { perDay: STATUS_LIMITS.perDay } });

      const updated = await app.inject({ method: "PUT", url: `${base}/settings`, headers, payload: { enabled: true, promos: false } });
      expect(updated.json().settings).toEqual({ enabled: true, newProducts: true, promos: false });

      const created = await app.inject({ method: "POST", url: `/organizations/${organization.id}/products`, headers, payload: { name: "Sac en cuir", description: "Cuir véritable." } });
      expect(created.json().statusQueued).toBe(true);

      const now = await app.inject({ method: "POST", url: `${base}/posts`, headers, payload: { text: "Ouvert dimanche ☀️" } });
      expect(now.statusCode).toBe(200);
      expect(now.json().post).toMatchObject({ state: "SENT", text: "Ouvert dimanche ☀️" });
      expect((await app.inject({ method: "POST", url: `${base}/posts`, headers, payload: {} })).statusCode).toBe(400);

      const list = (await app.inject({ method: "GET", url: base, headers })).json();
      expect(list.postedToday).toBe(1);
      const planned = list.posts.find((post: { state: string }) => post.state === "PENDING");
      expect(planned.productName).toBe("Sac en cuir");
      expect((await app.inject({ method: "DELETE", url: `${base}/posts/${planned.id}`, headers })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: `${base}/posts/${planned.id}`, headers })).statusCode).toBe(404);

      await prisma.user.create({ data: { organizationId: organization.id, email: "employe@example.com", passwordHash: await hashPassword(PASSWORD), name: "Employé", role: "AGENT" } });
      const agent = await login("employe@example.com");
      expect((await app.inject({ method: "GET", url: base, headers: agent })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: `${base}/posts`, headers: agent, payload: { text: "x" } })).statusCode).toBe(403);
    });
  });
});
