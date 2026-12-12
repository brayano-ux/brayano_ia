import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const mocks = vi.hoisted(() => ({ emails: [] as Array<{ to: string; subject: string }> }));
vi.mock("../notifications/email.service.js", () => ({
  isEmailConfigured: () => true,
  sendEmail: async (input: { to: string; subject: string }) => {
    mocks.emails.push({ to: input.to, subject: input.subject });
    return true;
  },
}));

import { buildServer } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { setBillingEnforcedForTests } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { setWhatsAppSenderForTests } from "../notifications/customer-message.js";
import { notifyOrganizationAdmins } from "../notifications/owner-notifications.js";
import { setPushSenderForTests } from "../notifications/push.service.js";
import { applyAiOrder } from "../orders/orders.service.js";
import { notifyOwner, setOwnerAlertPauseForTests } from "../owner-control/owner-alerts.js";
import { createTestOrganization, disconnectTestDatabase, integrationEnabled, resetDatabase } from "../test-support/integration.js";
import { assignConversation } from "./assignment.service.js";
import { addAgent, listTeam } from "./team.service.js";

const OWNER = "237690111222";
const EMPLOYEE = "237690333444";
const CLIENT = "237690555666";
const ROBE = "11111111-1111-4111-8111-111111111111";
const PASSWORD = "motdepasse123";
const ALERT = { category: "orders" as const, title: "🛍️ Nouvelle commande de Fatou", body: "2 × Robe rouge. À confirmer.", url: "#/commandes", tag: "order-x" };

describe.skipIf(!integrationEnabled)("conversations confiées à un employé (base réelle)", () => {
  const whatsapp: Array<{ jid: string; text: string }> = [];
  const pushed: string[] = [];

  beforeEach(async () => {
    await resetDatabase();
    setBillingEnforcedForTests(false);
    whatsapp.length = 0;
    pushed.length = 0;
    mocks.emails.length = 0;
    setWhatsAppSenderForTests({ isConnected: () => true, send: async (_org, jid, text) => { whatsapp.push({ jid, text }); } });
    setPushSenderForTests(async (subscription) => { pushed.push(subscription.endpoint); });
    setOwnerAlertPauseForTests(async () => {});
  });
  afterEach(() => {
    setWhatsAppSenderForTests(null);
    setPushSenderForTests(null);
    setOwnerAlertPauseForTests(null);
  });
  afterAll(async () => { await disconnectTestDatabase(); });

  async function setup(options: { employeeNumber?: string | null } = {}) {
    const { organization, user: owner } = await createTestOrganization("Boutique Awa", { email: "awa@example.com", password: PASSWORD });
    await prisma.managerNumber.create({ data: { organizationId: organization.id, whatsappNumber: OWNER } });
    const employee = await prisma.user.create({
      data: { organizationId: organization.id, email: "paul@example.com", name: "Paul", passwordHash: await hashPassword(PASSWORD), role: "AGENT", whatsappNumber: options.employeeNumber === undefined ? EMPLOYEE : options.employeeNumber },
    });
    await prisma.pushSubscription.createMany({
      data: [
        { userId: owner.id, organizationId: organization.id, endpoint: "https://push.example/owner", p256dh: "k", auth: "a" },
        { userId: employee.id, organizationId: organization.id, endpoint: "https://push.example/paul", p256dh: "k", auth: "a" },
      ],
    });
    const contact = await prisma.contact.create({ data: { organizationId: organization.id, whatsappJid: `${CLIENT}@s.whatsapp.net`, displayName: "Fatou" } });
    const conversation = await prisma.conversation.create({ data: { organizationId: organization.id, contactId: contact.id, lastInboundAt: new Date() } });
    return { organization, owner, employee, conversation };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const alertedNumbers = () => whatsapp.filter((entry) => entry.text.startsWith("🛍️")).map((entry) => entry.jid);

  it("sans attribution : le propriétaire est prévenu comme avant (WhatsApp de gestion, notifications de toute l'équipe)", async () => {
    const { organization, conversation } = await setup();
    notifyOwner(organization.id, ALERT, { conversationId: conversation.id });
    await vi.waitFor(() => expect(alertedNumbers()).toEqual([`${OWNER}@s.whatsapp.net`]));
    await vi.waitFor(() => expect(pushed.sort()).toEqual(["https://push.example/owner", "https://push.example/paul"]));
  });

  it("client confié à un employé : lui seul reçoit les alertes, sur son WhatsApp et ses appareils", async () => {
    const { organization, owner, employee, conversation } = await setup();
    const assignment = await assignConversation(organization.id, conversation.id, employee.id, { userId: owner.id, role: "ADMIN" });
    expect(assignment.assignedUser).toEqual({ id: employee.id, name: "Paul" });
    // Il est prévenu qu'on lui confie ce client.
    await vi.waitFor(() => expect(whatsapp.find((entry) => entry.jid === `${EMPLOYEE}@s.whatsapp.net`)?.text).toContain("📌 Client confié : Fatou\nPropriétaire vous a confié ce client"));
    whatsapp.length = 0;
    pushed.length = 0;

    notifyOwner(organization.id, ALERT, { conversationId: conversation.id });
    await vi.waitFor(() => expect(alertedNumbers()).toEqual([`${EMPLOYEE}@s.whatsapp.net`]));
    await vi.waitFor(() => expect(pushed).toEqual(["https://push.example/paul"]));
    await settle();
    expect(alertedNumbers()).toEqual([`${EMPLOYEE}@s.whatsapp.net`]);

    // Les emails de ce client aussi.
    await notifyOrganizationAdmins(organization.id, () => ({ subject: "Commande", text: "…" }), { conversationId: conversation.id });
    expect(mocks.emails).toEqual([{ to: "paul@example.com", subject: "Commande" }]);
    mocks.emails.length = 0;
    await notifyOrganizationAdmins(organization.id, () => ({ subject: "Forfait", text: "…" }));
    expect(mocks.emails).toEqual([{ to: "awa@example.com", subject: "Forfait" }]);

    // Une alerte sans conversation (stock…) reste pour le propriétaire.
    whatsapp.length = 0;
    notifyOwner(organization.id, ALERT);
    await vi.waitFor(() => expect(alertedNumbers()).toEqual([`${OWNER}@s.whatsapp.net`]));
  });

  it("une vraie commande du client confié prévient l'employé", async () => {
    const { organization, owner, employee, conversation } = await setup();
    await prisma.orderSettings.create({ data: { organizationId: organization.id, enabled: true } });
    await prisma.product.create({ data: { id: ROBE, organizationId: organization.id, name: "Robe rouge", description: "Wax", price: "12 500 FCFA" } });
    await assignConversation(organization.id, conversation.id, employee.id, { userId: owner.id, role: "ADMIN" });
    whatsapp.length = 0;

    const outcome = await applyAiOrder(
      { action: "create", items: [{ productId: ROBE, quantity: 2 }], address: "Akwa", customerName: "Fatou" },
      { organizationId: organization.id, conversationId: conversation.id, contactJid: `${CLIENT}@s.whatsapp.net`, contactName: "Fatou" },
    );
    expect(outcome?.kind).toBe("create");
    await vi.waitFor(() => expect(whatsapp.find((entry) => entry.text.includes("Nouvelle commande"))?.jid).toBe(`${EMPLOYEE}@s.whatsapp.net`));
    await vi.waitFor(() => expect(mocks.emails.map((email) => email.to)).toEqual(["paul@example.com"]));
    await settle();
    expect(whatsapp.filter((entry) => entry.jid === `${OWNER}@s.whatsapp.net`)).toHaveLength(0);
  });

  it("employé injoignable (ni numéro, ni appareil) ou désactivé : le propriétaire prend le relais", async () => {
    const { organization, owner, employee, conversation } = await setup({ employeeNumber: null });
    await prisma.pushSubscription.deleteMany({ where: { userId: employee.id } });
    await assignConversation(organization.id, conversation.id, employee.id, { userId: owner.id, role: "ADMIN" });
    notifyOwner(organization.id, ALERT, { conversationId: conversation.id });
    await vi.waitFor(() => expect(alertedNumbers()).toEqual([`${OWNER}@s.whatsapp.net`]));

    await prisma.user.update({ where: { id: employee.id }, data: { whatsappNumber: EMPLOYEE, active: false } });
    whatsapp.length = 0;
    notifyOwner(organization.id, ALERT, { conversationId: conversation.id });
    await vi.waitFor(() => expect(alertedNumbers()).toEqual([`${OWNER}@s.whatsapp.net`]));
  });

  it("règles : l'employé prend un client libre ou le rend, mais ne le confie pas à un autre", async () => {
    const { organization, owner, employee, conversation } = await setup();
    const other = await prisma.user.create({ data: { organizationId: organization.id, email: "aicha@example.com", name: "Aïcha", passwordHash: "x", role: "AGENT" } });
    const paul = { userId: employee.id, role: "AGENT" as const };

    const taken = await assignConversation(organization.id, conversation.id, employee.id, paul);
    expect(taken.assignedUserId).toBe(employee.id);
    await settle();
    expect(whatsapp).toHaveLength(0); // il l'a pris lui-même : pas d'alerte

    await expect(assignConversation(organization.id, conversation.id, other.id, paul)).rejects.toThrow("Seul le propriétaire");
    await expect(assignConversation(organization.id, conversation.id, other.id, { userId: other.id, role: "AGENT" })).rejects.toThrow("Seul le propriétaire");
    expect((await assignConversation(organization.id, conversation.id, null, paul)).assignedUserId).toBeNull();

    expect((await assignConversation(organization.id, conversation.id, other.id, { userId: owner.id, role: "ADMIN" })).assignedUser?.name).toBe("Aïcha");
    await prisma.user.update({ where: { id: employee.id }, data: { active: false } });
    await expect(assignConversation(organization.id, conversation.id, employee.id, { userId: owner.id, role: "ADMIN" })).rejects.toThrow("introuvable ou son compte est désactivé");

    // Un membre supprimé libère ses clients.
    await prisma.user.delete({ where: { id: other.id } });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } })).assignedUserId).toBeNull();
  });

  it("équipe : numéro WhatsApp de l'employé et nombre de clients confiés", async () => {
    const { organization, owner, employee, conversation } = await setup();
    const added = await addAgent(organization.id, { name: "Aïcha", email: "aicha@example.com", password: PASSWORD, whatsappNumber: "+237 6 90 77 88 99" });
    expect(added.whatsappNumber).toBe("237690778899");
    await expect(addAgent(organization.id, { name: "X", email: "x@example.com", password: PASSWORD, whatsappNumber: "abc" })).rejects.toThrow("Numéro WhatsApp invalide");

    await assignConversation(organization.id, conversation.id, employee.id, { userId: owner.id, role: "ADMIN" });
    const team = await listTeam(organization.id);
    expect(team.find((member) => member.id === employee.id)).toMatchObject({ whatsappNumber: EMPLOYEE, assignedConversations: 1 });
    expect(team.find((member) => member.id === added.id)?.assignedConversations).toBe(0);
  });

  describe("API", () => {
    let app: FastifyInstance;
    beforeAll(async () => { app = await buildServer({ restoreConnections: false }); });
    afterAll(async () => { await app.close(); });

    let loginCounter = 0;
    async function login(email: string) {
      loginCounter += 1;
      const response = await app.inject({ method: "POST", url: "/login", headers: { "x-forwarded-for": `10.8.0.${loginCounter}` }, payload: { email, password: PASSWORD } });
      return { authorization: `Bearer ${response.json().token as string}` };
    }

    it("confier, voir à qui, prendre et rendre ; numéro de l'employé dans l'équipe", async () => {
      const { organization, employee, conversation } = await setup();
      const owner = await login("awa@example.com");
      const paul = await login("paul@example.com");
      const url = `/organizations/${organization.id}/conversations/${conversation.id}`;

      expect((await app.inject({ method: "GET", url: "/me", headers: paul })).json().user.id).toBe(employee.id);

      const assigned = await app.inject({ method: "PUT", url: `${url}/assignee`, headers: owner, payload: { userId: employee.id } });
      expect(assigned.statusCode).toBe(200);
      expect(assigned.json().assignment.assignedUser).toEqual({ id: employee.id, name: "Paul" });
      expect((await app.inject({ method: "GET", url, headers: paul })).json().conversation.assignedUser).toEqual({ id: employee.id, name: "Paul" });
      const list = (await app.inject({ method: "GET", url: `/organizations/${organization.id}/conversations`, headers: paul })).json();
      expect(list.conversations[0].assignedUserId).toBe(employee.id);

      expect((await app.inject({ method: "PUT", url: `${url}/assignee`, headers: paul, payload: { userId: null } })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url: `${url}/assignee`, headers: paul, payload: { userId: employee.id } })).statusCode).toBe(200);
      const ownerId = (await app.inject({ method: "GET", url: "/me", headers: owner })).json().user.id;
      expect((await app.inject({ method: "PUT", url: `${url}/assignee`, headers: paul, payload: { userId: ownerId } })).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: `${url}/assignee`, headers: owner, payload: { userId: "pas-un-id" } })).statusCode).toBe(400);

      const updated = await app.inject({ method: "PUT", url: `/organizations/${organization.id}/team/${employee.id}`, headers: owner, payload: { whatsappNumber: "6 90 12 34 56" } });
      expect(updated.json().member.whatsappNumber).toBe("237690123456");
      expect((await app.inject({ method: "PUT", url: `/organizations/${organization.id}/team/${employee.id}`, headers: owner, payload: { whatsappNumber: null } })).json().member.whatsappNumber).toBeNull();
    });
  });
});
