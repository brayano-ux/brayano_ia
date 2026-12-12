import { BILLING_PLANS } from "../billing/billing-plans.js";
import { assertCanAddTeamMember } from "../billing/subscription.service.js";
import { prisma } from "../database/client.js";
import { hashPassword } from "../routes/auth.route.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { normalizeWhatsAppNumber } from "../shared/phone.js";
import { countAssignedConversations } from "./assignment.service.js";

/**
 * Nombre maximal d'employés, quel que soit le forfait : celui du forfait le plus complet (10 avec Business).
 * Le propriétaire ne compte pas : le forfait promet des employés « en plus du propriétaire ».
 */
export const MAX_EMPLOYEES = Math.max(...Object.values(BILLING_PLANS).map((plan) => plan.features.teamMembers));
/** Taille maximale de l'équipe affichée par le tableau de bord : le propriétaire et ses employés. */
export const MAX_TEAM_MEMBERS = MAX_EMPLOYEES + 1;

const memberSelect = { id: true, name: true, email: true, role: true, active: true, whatsappNumber: true, createdAt: true } as const;

export async function listTeam(organizationId: string) {
  const [members, assigned] = await Promise.all([
    prisma.user.findMany({ where: { organizationId }, select: memberSelect, orderBy: [{ role: "asc" }, { createdAt: "asc" }] }),
    countAssignedConversations(organizationId),
  ]);
  return members.map((member) => ({ ...member, assignedConversations: assigned.get(member.id) ?? 0 }));
}

/** Numéro WhatsApp d'un employé (alertes des clients qui lui sont confiés) : vide = aucun. */
function parseMemberNumber(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  const number = normalizeWhatsAppNumber(text);
  if (!number) throw new ValidationError("Numéro WhatsApp invalide. Écrivez-le avec l'indicatif du pays (ex. 237 6 90 11 22 33).");
  return number;
}

export async function setAgentWhatsAppNumber(organizationId: string, userId: string, raw: string | null, actingUserId: string | undefined) {
  await findAgent(organizationId, userId, actingUserId);
  return prisma.user.update({ where: { id: userId }, data: { whatsappNumber: parseMemberNumber(raw) }, select: memberSelect });
}

export async function addAgent(organizationId: string, input: { name: string; email: string; password: string; whatsappNumber?: string | null | undefined }) {
  const email = input.email.trim().toLowerCase();
  const employees = await prisma.user.count({ where: { organizationId, role: "AGENT" } });
  await assertCanAddTeamMember(organizationId, employees);
  if (employees >= MAX_EMPLOYEES) throw new ValidationError(`Votre équipe est limitée à ${MAX_EMPLOYEES} employés.`);
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) throw new ValidationError("Cette adresse email est déjà utilisée par un autre compte.");
  const whatsappNumber = parseMemberNumber(input.whatsappNumber);
  return prisma.user.create({
    data: { organizationId, email, name: input.name.trim(), passwordHash: await hashPassword(input.password), role: "AGENT", whatsappNumber },
    select: memberSelect,
  });
}

async function findAgent(organizationId: string, userId: string, actingUserId: string | undefined) {
  const member = await prisma.user.findFirst({ where: { id: userId, organizationId }, select: { id: true, role: true } });
  if (!member) throw new NotFoundError("Membre introuvable.");
  if (member.id === actingUserId) throw new ValidationError("Vous ne pouvez pas modifier votre propre compte ici.");
  if (member.role !== "AGENT") throw new ValidationError("Seuls les comptes employés peuvent être modifiés ici.");
  return member;
}

export async function setAgentActive(organizationId: string, userId: string, active: boolean, actingUserId: string | undefined) {
  await findAgent(organizationId, userId, actingUserId);
  const member = await prisma.user.update({ where: { id: userId }, data: { active }, select: memberSelect });
  if (!active) await prisma.session.deleteMany({ where: { userId } });
  return member;
}

export async function resetAgentPassword(organizationId: string, userId: string, password: string, actingUserId: string | undefined) {
  await findAgent(organizationId, userId, actingUserId);
  await prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password) } });
  await prisma.session.deleteMany({ where: { userId } });
}

export async function removeAgent(organizationId: string, userId: string, actingUserId: string | undefined) {
  await findAgent(organizationId, userId, actingUserId);
  await prisma.user.delete({ where: { id: userId } });
}
