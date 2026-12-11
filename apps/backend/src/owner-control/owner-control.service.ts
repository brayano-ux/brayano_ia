import { prisma } from "../database/client.js";
import { NotFoundError, ValidationError } from "../shared/errors.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber, sameWhatsAppNumber } from "../shared/phone.js";

/**
 * Pilotage de l'agent par WhatsApp : qui a le droit de lui donner des ordres, et les réglages du bilan du soir.
 *
 * Deux façons d'écrire à son agent :
 *  - depuis un numéro de gestion (le téléphone personnel du propriétaire, d'un gérant) vers le numéro de l'entreprise ;
 *  - depuis la discussion « Moi » du téléphone de l'entreprise, si le propriétaire l'a activée (un seul téléphone).
 */

export const MAX_MANAGER_NUMBERS = 5;
export const REPORT_HOURS = { min: 6, max: 23 } as const;
export const MORNING_HOURS = { min: 5, max: 12 } as const;

export interface ManagerNumberView {
  id: string;
  whatsappNumber: string;
  displayNumber: string;
  label: string | null;
  createdAt: Date;
}

const toView = (row: { id: string; whatsappNumber: string; label: string | null; createdAt: Date }): ManagerNumberView => ({
  id: row.id,
  whatsappNumber: row.whatsappNumber,
  displayNumber: formatWhatsAppNumber(row.whatsappNumber),
  label: row.label,
  createdAt: row.createdAt,
});

export async function listManagerNumbers(organizationId: string): Promise<ManagerNumberView[]> {
  const rows = await prisma.managerNumber.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" } });
  return rows.map(toView);
}

export async function addManagerNumber(organizationId: string, input: { whatsappNumber: string; label?: string | undefined }) {
  const digits = normalizeWhatsAppNumber(input.whatsappNumber);
  if (!digits) throw new ValidationError("Numéro WhatsApp invalide.");
  // Le numéro de l'entreprise elle-même : c'est la discussion « Moi » qu'il faut activer.
  const business = await prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { phoneNumber: true } });
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { whatsappNumber: true } });
  if (sameWhatsAppNumber(digits, business?.phoneNumber) || sameWhatsAppNumber(digits, organization?.whatsappNumber)) {
    throw new ValidationError("C'est le numéro de l'entreprise. Pour écrire à votre agent depuis ce téléphone, activez plutôt « Discussion Moi » ci-dessous.");
  }
  // Le WhatsApp d'une autre entreprise suivie par un agent : son agent répondrait au bilan, et les deux se répondraient sans fin.
  const otherAgent = await prisma.whatsAppAccount.findFirst({ where: { organizationId: { not: organizationId }, OR: [{ phoneNumber: digits }, { phoneNumber: `+${digits}` }, { phoneNumber: { startsWith: `${digits}@` } }] }, select: { id: true } });
  if (otherAgent) {
    throw new ValidationError("Ce numéro est déjà le WhatsApp d'une entreprise où répond un agent : les deux agents se répondraient sans fin. Ajoutez plutôt votre numéro personnel.");
  }
  const existing = await prisma.managerNumber.findUnique({ where: { organizationId_whatsappNumber: { organizationId, whatsappNumber: digits } } });
  if (!existing && (await prisma.managerNumber.count({ where: { organizationId } })) >= MAX_MANAGER_NUMBERS) {
    throw new ValidationError(`Vous pouvez enregistrer jusqu'à ${MAX_MANAGER_NUMBERS} numéros de gestion.`);
  }
  const label = input.label?.replace(/\s+/g, " ").trim().slice(0, 60) || null;
  const row = await prisma.managerNumber.upsert({
    where: { organizationId_whatsappNumber: { organizationId, whatsappNumber: digits } },
    update: { label },
    create: { organizationId, whatsappNumber: digits, label },
  });
  return toView(row);
}

export async function removeManagerNumber(organizationId: string, id: string) {
  const result = await prisma.managerNumber.deleteMany({ where: { id, organizationId } });
  if (result.count === 0) throw new NotFoundError("Numéro introuvable.");
}

export async function getOwnerControlSettings(organizationId: string) {
  const row = await prisma.ownerControlSettings.findUnique({ where: { organizationId } });
  return {
    selfChatEnabled: row?.selfChatEnabled ?? false,
    dailyReportEnabled: row?.dailyReportEnabled ?? true,
    dailyReportHour: row?.dailyReportHour ?? 20,
    dailyReportLastDay: row?.dailyReportLastDay ?? null,
    ownerAlertsEnabled: row?.ownerAlertsEnabled ?? true,
    morningDigestEnabled: row?.morningDigestEnabled ?? true,
    morningDigestHour: row?.morningDigestHour ?? 7,
  };
}

export async function updateOwnerControlSettings(
  organizationId: string,
  changes: {
    selfChatEnabled?: boolean | undefined;
    dailyReportEnabled?: boolean | undefined;
    dailyReportHour?: number | undefined;
    ownerAlertsEnabled?: boolean | undefined;
    morningDigestEnabled?: boolean | undefined;
    morningDigestHour?: number | undefined;
  },
) {
  if (changes.morningDigestHour !== undefined && (!Number.isInteger(changes.morningDigestHour) || changes.morningDigestHour < MORNING_HOURS.min || changes.morningDigestHour > MORNING_HOURS.max)) {
    throw new ValidationError(`Choisissez une heure entre ${MORNING_HOURS.min} h et ${MORNING_HOURS.max} h.`);
  }
  if (changes.dailyReportHour !== undefined && (!Number.isInteger(changes.dailyReportHour) || changes.dailyReportHour < REPORT_HOURS.min || changes.dailyReportHour > REPORT_HOURS.max)) {
    throw new ValidationError(`Choisissez une heure entre ${REPORT_HOURS.min} h et ${REPORT_HOURS.max} h.`);
  }
  const data = {
    ...(changes.selfChatEnabled !== undefined ? { selfChatEnabled: changes.selfChatEnabled } : {}),
    ...(changes.dailyReportEnabled !== undefined ? { dailyReportEnabled: changes.dailyReportEnabled } : {}),
    ...(changes.dailyReportHour !== undefined ? { dailyReportHour: changes.dailyReportHour } : {}),
    ...(changes.ownerAlertsEnabled !== undefined ? { ownerAlertsEnabled: changes.ownerAlertsEnabled } : {}),
    ...(changes.morningDigestEnabled !== undefined ? { morningDigestEnabled: changes.morningDigestEnabled } : {}),
    ...(changes.morningDigestHour !== undefined ? { morningDigestHour: changes.morningDigestHour } : {}),
  };
  await prisma.ownerControlSettings.upsert({ where: { organizationId }, update: data, create: { organizationId, ...data } });
  return getOwnerControlSettings(organizationId);
}

/** Vrai si ce numéro (ou JID WhatsApp) est un numéro de gestion de l'entreprise. */
export async function isManagerNumber(organizationId: string, fromJidOrNumber: string): Promise<boolean> {
  if (!fromJidOrNumber.endsWith("@s.whatsapp.net") && fromJidOrNumber.includes("@")) return false;
  const rows = await prisma.managerNumber.findMany({ where: { organizationId }, select: { whatsappNumber: true } });
  return rows.some((row) => sameWhatsAppNumber(row.whatsappNumber, fromJidOrNumber));
}

export async function isSelfChatEnabled(organizationId: string) {
  return (await prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { selfChatEnabled: true } }))?.selfChatEnabled ?? false;
}
