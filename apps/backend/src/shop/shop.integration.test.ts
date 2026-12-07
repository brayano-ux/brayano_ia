import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../app.js";
import { resetRateLimitsForTests } from "../auth/rate-limit.js";
import { prisma } from "../database/client.js";
import {
  aiReply, createTestOrganization, deliver, disconnectTestDatabase, FakeWhatsApp, inbound, installScriptedAi, integrationEnabled, resetDatabase,
} from "../test-support/integration.js";

const PASSWORD = "motdepasse123";
const CLIENT = "237690778899";

describe.skipIf(!integrationEnabled)("boutique en ligne (base réelle)", () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildServer({ restoreConnections: false }); });
  afterAll(async () => {
    await app.close();
    await disconnectTestDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    resetRateLimitsForTests();
  });

  async function openShop() {
    const email = `awa-${Date.now()}@example.com`;
    const { organization } = await createTestOrganization("Boutique Awa", { email, password: PASSWORD });
    const robe = await prisma.product.create({ data: { organizationId: organization.id, name: "Robe wax", description: "Coton, toutes tailles", price: "12 500 FCFA", imageUrl: "https://cdn.example.com/robe.jpg" } });
    const sac = await prisma.product.create({ data: { organizationId: organization.id, name: "Sac <cuir>", description: "", price: "8 000 FCFA" } });
    await prisma.whatsAppAccount.create({ data: { organizationId: organization.id, phoneNumber: "237690000001", status: "CONNECTED" } });
    const login = await app.inject({ method: "POST", url: "/login", headers: { "x-forwarded-for": "10.7.0.1" }, payload: { email, password: PASSWORD } });
    const headers = { authorization: `Bearer ${login.json().token as string}` };
    const base = `/organizations/${organization.id}/shop`;
    const overview = await app.inject({ method: "GET", url: base, headers });
    expect(overview.json().settings).toMatchObject({ slug: "boutique-awa", enabled: false });
    const opened = await app.inject({ method: "PUT", url: base, headers, payload: { enabled: true, deliveryInfo: "Livraison à Douala : 1 000 FCFA" } });
    expect(opened.statusCode).toBe(200);
    expect(opened.json().url).toBe("http://localhost:3000/boutique/boutique-awa");
    expect(opened.json().number).toEqual({ phone: "237690000001", connected: true });
    return { organization, robe, sac, headers, base };
  }

  async function prepareCart(items: Array<{ productId: string; quantity: number }>, extra: Record<string, unknown> = {}) {
    return app.inject({ method: "POST", url: "/boutique/boutique-awa/panier", payload: { items, name: "Paul", address: "Akwa, près de la pharmacie", ...extra } });
  }

  it("page publique : articles, échappement, CSP ; fermée ou inconnue : 404", async () => {
    await openShop();
    const page = await app.inject({ method: "GET", url: "/boutique/boutique-awa" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("script-src 'nonce-");
    expect(page.body).toContain("Robe wax");
    expect(page.body).toContain("Sac &lt;cuir&gt;");
    expect(page.body).toContain('property="og:image" content="https://cdn.example.com/robe.jpg"');
    expect((await app.inject({ method: "GET", url: "/boutique/boutique-inconnue" })).statusCode).toBe(404);
  });

  it("un client prépare son panier puis l'envoie sur WhatsApp : la commande est créée, avec un accusé de réception", async () => {
    const { organization, robe, sac } = await openShop();
    const created = await prepareCart([{ productId: robe.id, quantity: 2 }, { productId: sac.id, quantity: 1 }]);
    expect(created.statusCode).toBe(201);
    const { ref, token } = created.json() as { ref: string; token: string };

    const cartPage = await app.inject({ method: "GET", url: `/boutique/boutique-awa/panier/${ref}?k=${token}` });
    expect(cartPage.statusCode).toBe(200);
    expect(cartPage.body).toContain("Total : 33 000 FCFA");
    expect(cartPage.body).toContain("https://wa.me/237690000001?text=Commande%20" + ref);
    expect((await app.inject({ method: "GET", url: `/boutique/boutique-awa/panier/${ref}?k=faux` })).statusCode).toBe(404);

    const calls = installScriptedAi([aiReply()]);
    const whatsapp = new FakeWhatsApp();
    await deliver(organization.id, whatsapp, inbound(CLIENT, `Commande ${ref}\n• 2 × Robe wax\n• 1 × Sac <cuir>\nTotal : 33 000 FCFA`));

    expect(calls).toHaveLength(0);
    const order = await prisma.order.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(order).toMatchObject({ shopRef: ref, total: 33_000, customerName: "Paul", deliveryAddress: "Akwa, près de la pharmacie", contactJid: `${CLIENT}@s.whatsapp.net` });
    expect(whatsapp.sent).toHaveLength(1);
    expect(whatsapp.sent[0]!.text).toContain(`Commande ${ref} bien reçue`);

    // Renvoyé une seconde fois : pas de doublon.
    await deliver(organization.id, whatsapp, inbound(CLIENT, `Commande ${ref}`));
    expect(await prisma.order.count()).toBe(1);
    expect(whatsapp.sent[1]!.text).toContain("déjà enregistrée");

    // Le même panier envoyé depuis un autre numéro n'est pas « volé » : l'agent répond normalement.
    await deliver(organization.id, new FakeWhatsApp(), inbound("237655000002", `Commande ${ref}`));
    expect(await prisma.order.count()).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("panier refait à l'identique dans la demi-heure : pas de seconde commande", async () => {
    const { organization, robe } = await openShop();
    const first = (await prepareCart([{ productId: robe.id, quantity: 1 }])).json() as { ref: string };
    const second = (await prepareCart([{ productId: robe.id, quantity: 1 }])).json() as { ref: string };
    installScriptedAi([aiReply()]);
    const whatsapp = new FakeWhatsApp();
    await deliver(organization.id, whatsapp, inbound(CLIENT, `Commande ${first.ref}`));
    await deliver(organization.id, whatsapp, inbound(CLIENT, `Commande ${second.ref}`));
    expect(await prisma.order.count()).toBe(1);
  });

  it("le serveur revérifie : article en rupture, nom manquant, robot, boutique sans produit", async () => {
    const { organization, robe, sac, headers, base } = await openShop();
    expect((await prepareCart([{ productId: robe.id, quantity: 1 }], { name: "" })).json().message).toMatch(/nom/);
    expect((await prepareCart([])).statusCode).toBe(400);
    expect((await prepareCart([{ productId: robe.id, quantity: 1 }], { website: "spam.example" })).statusCode).toBe(400);
    await prisma.product.update({ where: { id: sac.id }, data: { outOfStock: true } });
    expect((await prepareCart([{ productId: sac.id, quantity: 1 }])).json().message).toMatch(/Plus en stock/);

    // Rupture survenue entre le panier et l'envoi : pas de commande, le client et le propriétaire sont prévenus.
    const cart = (await prepareCart([{ productId: robe.id, quantity: 1 }])).json() as { ref: string };
    await prisma.product.update({ where: { id: robe.id }, data: { outOfStock: true } });
    installScriptedAi([aiReply()]);
    const whatsapp = new FakeWhatsApp();
    await deliver(organization.id, whatsapp, inbound(CLIENT, `Commande ${cart.ref}`));
    expect(await prisma.order.count()).toBe(0);
    expect(whatsapp.sent[0]!.text).toMatch(/n'est plus en stock/);

    const page = await app.inject({ method: "GET", url: "/boutique/boutique-awa" });
    expect(page.body).toContain("Aucun article disponible à la commande");
    expect(page.body).not.toContain('id="order"');

    await prisma.product.updateMany({ data: { active: false } });
    await app.inject({ method: "PUT", url: base, headers, payload: { enabled: false } });
    const reopen = await app.inject({ method: "PUT", url: base, headers, payload: { enabled: true } });
    expect(reopen.statusCode).toBe(400);
  });

  it("adresse déjà prise ou invalide ; IP qui enchaîne les adresses inconnues bloquée avant toute lecture", async () => {
    const { headers, base } = await openShop();
    const other = await createTestOrganization("Autre");
    await prisma.shopSettings.create({ data: { organizationId: other.organization.id, slug: "chez-autre" } });
    expect((await app.inject({ method: "PUT", url: base, headers, payload: { slug: "chez-autre" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: base, headers, payload: { slug: "Mauvaise Adresse" } })).statusCode).toBe(400);

    for (let index = 0; index < 30; index += 1) await app.inject({ method: "GET", url: `/boutique/inconnue-${index}`, headers: { "x-forwarded-for": "10.8.0.9" } });
    const blocked = await app.inject({ method: "GET", url: "/boutique/boutique-awa", headers: { "x-forwarded-for": "10.8.0.9" } });
    expect(blocked.statusCode).toBe(429);
  });

  it("l'agent connaît le lien de la boutique ouverte", async () => {
    const { organization } = await openShop();
    const calls = installScriptedAi([aiReply()]);
    await deliver(organization.id, new FakeWhatsApp(), inbound(CLIENT, "Vous avez un catalogue ?"));
    expect(calls[0]!.systemPrompt).toContain("BOUTIQUE EN LIGNE : http://localhost:3000/boutique/boutique-awa");
  });
});
