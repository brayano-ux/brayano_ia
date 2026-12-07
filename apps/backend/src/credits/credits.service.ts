import { addDays, formatLocalDate, zonedTimeToUtc } from "../appointments/availability.js";
import { assertFeature } from "../billing/subscription.service.js";
import { setPaymentCheckPending, shouldReactivateAiAfterHandoff } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import type { CreditCustomer, CreditEntry } from "../generated/prisma/client.js";
import { notifyOrganizationPush } from "../notifications/push.service.js";
import { formatAmount } from "../orders/order-logic.js";
import { AppError, NotFoundError, ValidationError } from "../shared/errors.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber, sameWhatsAppNumber } from "../shared/phone.js";
import {
  applyCreditChange,
  type CreditBalanceState,
  type CreditContactState,
  type CreditLanguage,
  type CreditReminderSettings,
  isCreditLanguage,
  isPermanentBlocker,
  MAX_CREDIT_AMOUNT,
  normalizeName,
  REMINDER_BLOCKER_LABELS,
  reminderDecision,
} from "./credit-rules.js";
import { buildReminderText } from "./credit-templates.js";

export const DEFAULT_TIMEZONE = "Africa/Douala";
/** Au plus 1 000 fiches dans la liste (la recherche porte, elle, sur toutes les fiches). */
export const LIST_LIMIT = 1000;
export const REMINDER_LIMITS = { firstReminderAfterDays: { min: 0, max: 60 }, repeatEveryDays: { min: 2, max: 60 }, maxReminders: { min: 1, max: 10 } } as const;

/** Qui a écrit la ligne : une personne du tableau de bord ou un numéro de gestion sur WhatsApp. */
export interface CreditActor {
  source: "DASHBOARD" | "WHATSAPP";
  userId?: string | null;
  name?: string | null;
  number?: string | null;
}

export type CreditFilter = "owing" | "all" | "to_call" | "claimed";

// ----- Réglages -----

export async function getCreditSettings(organizationId: string) {
  return prisma.creditSettings.upsert({ where: { organizationId }, create: { organizationId }, update: {} });
}

export function reminderSettingsOf(row: Awaited<ReturnType<typeof getCreditSettings>>): CreditReminderSettings {
  return {
    remindersEnabled: row.remindersEnabled,
    firstReminderAfterDays: row.firstReminderAfterDays,
    repeatEveryDays: row.repeatEveryDays,
    maxReminders: row.maxReminders,
    skipSundays: row.skipSundays,
  };
}

export async function updateCreditSettings(organizationId: string, input: { [K in keyof CreditReminderSettings]?: CreditReminderSettings[K] | undefined }) {
  const patch = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<CreditReminderSettings>;
  if (patch.repeatEveryDays !== undefined && patch.repeatEveryDays < REMINDER_LIMITS.repeatEveryDays.min) {
    throw new ValidationError("Laissez au moins 2 jours entre deux rappels.");
  }
  // Les rappels automatiques sont des relances : réservés aux forfaits qui les incluent (402 sinon).
  if (patch.remindersEnabled) await assertFeature(organizationId, "followUps");
  await getCreditSettings(organizationId);
  return prisma.creditSettings.update({ where: { organizationId }, data: patch });
}

export async function organizationTimezone(organizationId: string): Promise<string> {
  const settings = await prisma.aiSettings.findUnique({ where: { organizationId }, select: { businessTimezone: true } });
  return settings?.businessTimezone || DEFAULT_TIMEZONE;
}

// ----- Contacts reliés -----

export interface LinkedContact extends CreditContactState {
  contactId: string;
  conversationId: string | null;
}

/** État WhatsApp des contacts reliés aux fiches : a-t-il écrit, STOP, numéro ignoré, conversation reprise à la main… */
export async function loadLinkedContacts(organizationId: string, contactIds: string[], now = new Date()): Promise<Map<string, LinkedContact>> {
  const ids = [...new Set(contactIds)];
  const result = new Map<string, LinkedContact>();
  if (!ids.length) return result;
  const [contacts, conversations, ignored, managers] = await Promise.all([
    prisma.contact.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, whatsappJid: true, optedOut: true } }),
    prisma.conversation.findMany({
      where: { organizationId, contactId: { in: ids } },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        contactId: true,
        status: true,
        aiEnabled: true,
        updatedAt: true,
        lastInboundAt: true,
        messages: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } },
      },
    }),
    prisma.ignoredContact.findMany({ where: { organizationId }, select: { whatsappNumber: true } }),
    prisma.managerNumber.findMany({ where: { organizationId }, select: { whatsappNumber: true } }),
  ]);
  for (const contact of contacts) {
    const own = conversations.filter((conversation) => conversation.contactId === contact.id);
    const lastMessages = own.flatMap((conversation) => conversation.messages.map((message) => message.createdAt.getTime()));
    const current = own[0] ?? null;
    result.set(contact.id, {
      contactId: contact.id,
      jid: contact.whatsappJid,
      optedOut: contact.optedOut,
      ignored: ignored.some((row) => sameWhatsAppNumber(row.whatsappNumber, contact.whatsappJid)),
      manager: contact.whatsappJid.endsWith("@s.whatsapp.net") && managers.some((row) => sameWhatsAppNumber(row.whatsappNumber, contact.whatsappJid)),
      hasWritten: own.some((conversation) => conversation.lastInboundAt !== null),
      lastMessageAt: lastMessages.length ? new Date(Math.max(...lastMessages)) : null,
      // Le propriétaire a repris la conversation : pas de rappel automatique tant que la reprise n'a pas expiré (24 h).
      handedOver: Boolean(
        current && (current.status === "CLOSED" || (current.status === "HUMAN_HANDOFF" && !current.aiEnabled && !shouldReactivateAiAfterHandoff(current.updatedAt, now))),
      ),
      conversationId: current?.id ?? null,
    });
  }
  return result;
}

/** Relie en une fois les fiches qui ont un numéro aux contacts WhatsApp de même numéro (contacts créés après la fiche). */
export async function linkContactsByPhone(organizationId: string) {
  await prisma.$executeRaw`
    UPDATE credit_customers AS cc SET contact_id = c.id
    FROM contacts AS c
    WHERE cc.organization_id = ${organizationId} AND cc.contact_id IS NULL AND cc.phone IS NOT NULL
      AND c.organization_id = cc.organization_id AND c.whatsapp_jid = cc.phone || '@s.whatsapp.net'`;
}

async function contactIdForPhone(organizationId: string, phone: string | null): Promise<string | null> {
  if (!phone) return null;
  const contact = await prisma.contact.findUnique({ where: { organizationId_whatsappJid: { organizationId, whatsappJid: `${phone}@s.whatsapp.net` } }, select: { id: true } });
  return contact?.id ?? null;
}

// ----- Liste et fiche -----

function stateOf(customer: CreditCustomer): CreditBalanceState {
  const { balance, owingSince, dueOn, reminderCount, maxReachedAt, paymentClaimedAt, lastPaymentAt } = customer;
  return { balance, owingSince, dueOn, reminderCount, maxReachedAt, paymentClaimedAt, lastPaymentAt };
}

function viewOf(customer: CreditCustomer, settings: CreditReminderSettings, contact: LinkedContact | null, now: Date, timezone: string) {
  const decision = reminderDecision(customer, settings, contact, now, timezone);
  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    phoneDisplay: customer.phone ? formatWhatsAppNumber(customer.phone) : null,
    language: customer.language,
    balance: customer.balance,
    owingSince: customer.owingSince,
    dueOn: customer.dueOn,
    remindersPaused: customer.remindersPaused,
    reminderCount: customer.reminderCount,
    lastReminderAt: customer.lastReminderAt,
    maxReachedAt: customer.balance > 0 ? customer.maxReachedAt : null,
    paymentClaimedAt: customer.balance > 0 ? customer.paymentClaimedAt : null,
    lastPaymentAt: customer.lastPaymentAt,
    conversationId: contact?.conversationId ?? null,
    reminder: {
      due: decision.due,
      reason: decision.reason,
      label: decision.reason ? REMINDER_BLOCKER_LABELS[decision.reason] : null,
      nextOn: decision.nextOn,
      permanent: isPermanentBlocker(decision.reason),
    },
    createdAt: customer.createdAt,
  };
}

export type CreditCustomerView = ReturnType<typeof viewOf>;

function filterWhere(filter: CreditFilter) {
  switch (filter) {
    case "all":
      return {};
    case "to_call":
      return { balance: { gt: 0 }, maxReachedAt: { not: null } };
    case "claimed":
      return { balance: { gt: 0 }, paymentClaimedAt: { not: null } };
    default:
      return { balance: { gt: 0 } };
  }
}

export async function listCredits(organizationId: string, options: { filter?: CreditFilter | undefined; search?: string | undefined } = {}, now = new Date()) {
  await linkContactsByPhone(organizationId);
  const filter = options.filter ?? "owing";
  const where = { organizationId, ...filterWhere(filter) };
  const search = options.search?.trim() ?? "";
  let customers: CreditCustomer[];
  if (search) {
    // La recherche porte sur toutes les fiches, avant la limite d'affichage.
    const query = normalizeName(search);
    const digits = search.replace(/\D/g, "");
    const light = await prisma.creditCustomer.findMany({ where, select: { id: true, name: true, phone: true } });
    const ids = light
      .filter((row) => (query && normalizeName(row.name).includes(query)) || (digits.length >= 3 && (row.phone ?? "").includes(digits)))
      .map((row) => row.id);
    customers = await prisma.creditCustomer.findMany({ where: { organizationId, id: { in: ids } }, orderBy: [{ balance: "desc" }, { name: "asc" }], take: LIST_LIMIT });
  } else {
    customers = await prisma.creditCustomer.findMany({ where, orderBy: [{ balance: "desc" }, { name: "asc" }], take: LIST_LIMIT });
  }

  const [settingsRow, timezone, owing, toCall, claimed, total] = await Promise.all([
    getCreditSettings(organizationId),
    organizationTimezone(organizationId),
    prisma.creditCustomer.aggregate({ where: { organizationId, balance: { gt: 0 } }, _sum: { balance: true }, _count: true }),
    prisma.creditCustomer.count({ where: { organizationId, ...filterWhere("to_call") } }),
    prisma.creditCustomer.count({ where: { organizationId, ...filterWhere("claimed") } }),
    prisma.creditCustomer.count({ where: { organizationId } }),
  ]);
  const settings = reminderSettingsOf(settingsRow);
  const contacts = await loadLinkedContacts(organizationId, customers.flatMap((customer) => (customer.contactId ? [customer.contactId] : [])), now);
  return {
    customers: customers.map((customer) => viewOf(customer, settings, customer.contactId ? contacts.get(customer.contactId) ?? null : null, now, timezone)),
    truncated: customers.length >= LIST_LIMIT,
    totals: { owed: owing._sum.balance ?? 0, customersOwing: owing._count, toCall, claimed, customers: total },
    settings: settingsRow,
  };
}

async function findCustomer(organizationId: string, customerId: string): Promise<CreditCustomer> {
  const customer = await prisma.creditCustomer.findFirst({ where: { id: customerId, organizationId } });
  if (!customer) throw new NotFoundError("Client introuvable dans le cahier.");
  return customer;
}

export async function getCreditCustomer(organizationId: string, customerId: string, now = new Date()) {
  await linkContactsByPhone(organizationId);
  const customer = await findCustomer(organizationId, customerId);
  const [settingsRow, timezone, entries, reminders] = await Promise.all([
    getCreditSettings(organizationId),
    organizationTimezone(organizationId),
    prisma.creditEntry.findMany({ where: { customerId }, orderBy: { createdAt: "desc" }, take: 200 }),
    prisma.creditReminder.findMany({ where: { customerId }, orderBy: { sentAt: "desc" }, take: 50 }),
  ]);
  const contacts = customer.contactId ? await loadLinkedContacts(organizationId, [customer.contactId], now) : new Map<string, LinkedContact>();
  return {
    customer: viewOf(customer, reminderSettingsOf(settingsRow), customer.contactId ? contacts.get(customer.contactId) ?? null : null, now, timezone),
    entries: entries.map(entryView),
    reminders: reminders.map((reminder) => ({ id: reminder.id, number: reminder.number, amount: reminder.amount, text: reminder.text, sentAt: reminder.sentAt, manual: reminder.manual })),
  };
}

function entryView(entry: CreditEntry) {
  return {
    id: entry.id,
    kind: entry.kind,
    amount: entry.amount,
    label: entry.label,
    dueOn: entry.dueOn,
    occurredOn: entry.occurredOn,
    voidedAt: entry.voidedAt,
    createdByName: entry.createdByName,
    createdByNumber: entry.createdByNumber ? formatWhatsAppNumber(entry.createdByNumber) : null,
    source: entry.source,
    createdAt: entry.createdAt,
  };
}

// ----- Fiches -----

function parsePhone(input: string | null | undefined): string | null {
  if (input === null || input === undefined || !input.trim()) return null;
  const phone = normalizeWhatsAppNumber(input);
  if (!phone) throw new ValidationError("Numéro WhatsApp invalide. Exemple : 6 90 00 00 00 ou +237 6 90 00 00 00.");
  return phone;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "P2002");
}

const duplicatePhone = () => new AppError("Un client du cahier a déjà ce numéro.", 409, "DUPLICATE_PHONE");

export interface CustomerInput {
  name: string;
  phone?: string | null | undefined;
  language?: CreditLanguage | undefined;
}

export async function createCreditCustomer(organizationId: string, input: CustomerInput) {
  const phone = parsePhone(input.phone);
  try {
    return await prisma.creditCustomer.create({
      data: {
        organizationId,
        name: input.name.trim(),
        phone,
        language: input.language ?? "fr",
        contactId: await contactIdForPhone(organizationId, phone),
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicatePhone();
    throw error;
  }
}

export interface CustomerPatch {
  name?: string | undefined;
  phone?: string | null | undefined;
  language?: CreditLanguage | undefined;
  remindersPaused?: boolean | undefined;
  dueOn?: string | null | undefined;
}

export async function updateCreditCustomer(organizationId: string, customerId: string, patch: CustomerPatch) {
  const customer = await findCustomer(organizationId, customerId);
  const data: Record<string, unknown> = {};
  if (patch.name !== undefined) data.name = patch.name.trim();
  if (patch.language !== undefined) data.language = patch.language;
  if (patch.remindersPaused !== undefined) data.remindersPaused = patch.remindersPaused;
  if (patch.dueOn !== undefined) data.dueOn = patch.dueOn;
  if (patch.phone !== undefined) {
    const phone = parsePhone(patch.phone);
    if (phone !== customer.phone) {
      data.phone = phone;
      // Nouveau numéro : la fiche est reliée au contact de ce numéro (ou à personne).
      data.contactId = await contactIdForPhone(organizationId, phone);
    }
  }
  try {
    return await prisma.creditCustomer.update({ where: { id: customer.id }, data });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicatePhone();
    throw error;
  }
}

export async function deleteCreditCustomer(organizationId: string, customerId: string) {
  const customer = await findCustomer(organizationId, customerId);
  if (customer.balance > 0) throw new ValidationError(`${customer.name} doit encore ${formatAmount(customer.balance)} : notez d'abord le paiement.`);
  // Le solde peut avoir bougé entre-temps : on ne supprime qu'une fiche toujours à zéro.
  const deleted = await prisma.creditCustomer.deleteMany({ where: { id: customer.id, organizationId, balance: { lte: 0 } } });
  if (!deleted.count) throw new ValidationError("Le solde de ce client vient de changer : rechargez la page.");
}

// ----- Lignes du cahier -----

export interface EntryInput {
  kind: "DEBT" | "PAYMENT";
  amount: number;
  label?: string | null | undefined;
  dueOn?: string | null | undefined;
}

export async function addCreditEntry(organizationId: string, customerId: string, input: EntryInput, actor: CreditActor, now = new Date()) {
  if (!Number.isInteger(input.amount) || input.amount <= 0 || input.amount > MAX_CREDIT_AMOUNT) throw new ValidationError("Montant invalide.");
  const timezone = await organizationTimezone(organizationId);
  return prisma.$transaction(async (tx) => {
    // Verrou sur la fiche : deux lignes en même temps ne se marchent pas dessus.
    await tx.$queryRaw`SELECT id FROM credit_customers WHERE id = ${customerId} AND organization_id = ${organizationId} FOR UPDATE`;
    const customer = await tx.creditCustomer.findFirst({ where: { id: customerId, organizationId } });
    if (!customer) throw new NotFoundError("Client introuvable dans le cahier.");
    if (input.kind === "PAYMENT" && input.amount > customer.balance) {
      throw new ValidationError(
        customer.balance > 0
          ? `Ce paiement (${formatAmount(input.amount)}) dépasse ce que doit ${customer.name} (reste ${formatAmount(customer.balance)}).`
          : `${customer.name} ne doit rien : pas de paiement à noter.`,
      );
    }
    if (input.kind === "DEBT" && customer.balance + input.amount > 2_000_000_000) throw new ValidationError("Montant trop élevé.");
    const next = applyCreditChange(stateOf(customer), input.kind === "DEBT" ? { kind: "DEBT", amount: input.amount, dueOn: input.dueOn ?? null } : { kind: "PAYMENT", amount: input.amount }, now);
    const entry = await tx.creditEntry.create({
      data: {
        organizationId,
        customerId,
        kind: input.kind,
        amount: input.amount,
        label: input.label?.trim() || null,
        dueOn: input.kind === "DEBT" ? input.dueOn ?? null : null,
        occurredOn: formatLocalDate(now, timezone),
        createdByUserId: actor.userId ?? null,
        createdByName: actor.name ?? null,
        createdByNumber: actor.number ?? null,
        source: actor.source,
        createdAt: now,
      },
    });
    const updated = await tx.creditCustomer.update({ where: { id: customerId }, data: next });
    return { entry, customer: updated };
  });
}

export async function voidCreditEntry(organizationId: string, entryId: string, now = new Date()) {
  const found = await prisma.creditEntry.findFirst({ where: { id: entryId, organizationId }, select: { customerId: true } });
  if (!found) throw new NotFoundError("Ligne introuvable.");
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM credit_customers WHERE id = ${found.customerId} FOR UPDATE`;
    const entry = await tx.creditEntry.findFirst({ where: { id: entryId, organizationId } });
    const customer = await tx.creditCustomer.findFirst({ where: { id: found.customerId, organizationId } });
    if (!entry || !customer) throw new NotFoundError("Ligne introuvable.");
    if (entry.voidedAt) throw new ValidationError("Cette ligne est déjà annulée.");
    if (entry.kind === "DEBT" && entry.amount > customer.balance) {
      throw new ValidationError(`Annuler cette dette rendrait le solde négatif : annulez d'abord le paiement qui la réglait.`);
    }
    const next = applyCreditChange(stateOf(customer), { kind: entry.kind === "DEBT" ? "VOID_DEBT" : "VOID_PAYMENT", amount: entry.amount }, now);
    const voided = await tx.creditEntry.updateMany({ where: { id: entry.id, voidedAt: null }, data: { voidedAt: now } });
    if (!voided.count) throw new ValidationError("Cette ligne est déjà annulée.");
    const updated = await tx.creditCustomer.update({ where: { id: customer.id }, data: next });
    return { entry: { ...entry, voidedAt: now }, customer: updated };
  });
}

/** « Le client dit avoir payé » vérifié par le propriétaire (sans paiement à noter) : les rappels reprennent. */
export async function dismissPaymentClaim(organizationId: string, customerId: string) {
  const customer = await findCustomer(organizationId, customerId);
  return prisma.creditCustomer.update({ where: { id: customer.id }, data: { paymentClaimedAt: null } });
}

/** Le client a dit à l'agent qu'il a payé sa dette : plus de rappel pendant quelques jours, le propriétaire vérifie. */
export async function markPaymentClaimed(organizationId: string, customerId: string, conversationId: string | null, now = new Date()) {
  const updated = await prisma.creditCustomer.updateMany({ where: { id: customerId, organizationId, balance: { gt: 0 } }, data: { paymentClaimedAt: now } });
  if (!updated.count) return false;
  const customer = await prisma.creditCustomer.findUnique({ where: { id: customerId }, select: { name: true, balance: true } });
  if (conversationId) await setPaymentCheckPending(conversationId, true);
  await notifyOrganizationPush(organizationId, {
    category: "payments",
    title: `💰 ${customer?.name ?? "Un client"} dit avoir payé sa dette`,
    body: `Il devait ${formatAmount(customer?.balance ?? 0)}. Vérifiez votre compte, puis notez le paiement dans « Crédits ».`,
    url: "#/credits",
    tag: `credit-claim-${customerId}`,
  });
  return true;
}

// ----- Rappel envoyé depuis le téléphone du propriétaire -----

export async function creditReminderPreview(organizationId: string, customerId: string) {
  const customer = await findCustomer(organizationId, customerId);
  if (customer.balance <= 0) throw new ValidationError("Ce client ne doit rien.");
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  const number = customer.reminderCount + 1;
  const text = buildReminderText({
    language: isCreditLanguage(customer.language) ? customer.language : "fr",
    business: organization?.name ?? "",
    amount: customer.balance,
    dueOn: customer.dueOn,
    number,
  });
  // Envoi depuis le téléphone du propriétaire : WhatsApp s'ouvre avec le texte prêt, une personne appuie sur « Envoyer ».
  return { text, number, waLink: customer.phone ? `https://wa.me/${customer.phone}?text=${encodeURIComponent(text)}` : null };
}

/**
 * Le propriétaire a envoyé le rappel n° `number` lui-même : il compte comme un rappel (espacement et plafond),
 * sinon le cycle automatique renverrait le même texte quelques heures plus tard.
 */
export async function recordManualReminder(organizationId: string, customerId: string, number: number, now = new Date()) {
  const settings = await getCreditSettings(organizationId);
  return prisma.$transaction(async (tx) => {
    const customer = await tx.creditCustomer.findFirst({ where: { id: customerId, organizationId } });
    if (!customer) throw new NotFoundError("Client introuvable dans le cahier.");
    // Déjà compté (double clic, deuxième onglet) ou plus rien à payer : on n'ajoute rien.
    if (number !== customer.reminderCount + 1 || customer.balance <= 0) return { recorded: false };
    const updated = await tx.creditCustomer.updateMany({
      where: { id: customerId, organizationId, reminderCount: customer.reminderCount, balance: { gt: 0 } },
      data: { reminderCount: number, lastReminderAt: now, ...(number >= settings.maxReminders ? { maxReachedAt: now } : {}) },
    });
    if (!updated.count) return { recorded: false };
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    const text = buildReminderText({
      language: isCreditLanguage(customer.language) ? customer.language : "fr",
      business: organization?.name ?? "",
      amount: customer.balance,
      dueOn: customer.dueOn,
      number,
    });
    await tx.creditReminder.create({ data: { organizationId, customerId, number, amount: customer.balance, text, sentAt: now, manual: true } });
    return { recorded: true };
  });
}

// ----- Agent client -----

export type ContactCredit =
  | { found: false }
  | { found: true; customerId: string; name: string; balance: number; dueOn: string | null; lastPayment: { amount: number; occurredOn: string } | null };

/**
 * Crédit du contact qui écrit, pour le prompt de l'agent. Null si l'entreprise n'utilise pas le cahier.
 * La recherche se fait par contact, ou par numéro exact (la fiche est alors reliée) : jamais par nom.
 */
export async function findCreditForContact(organizationId: string, contactId: string, jid: string): Promise<ContactCredit | null> {
  let customer = await prisma.creditCustomer.findFirst({ where: { organizationId, contactId }, orderBy: { balance: "desc" } });
  if (!customer) {
    if (!(await prisma.creditCustomer.findFirst({ where: { organizationId }, select: { id: true } }))) return null;
    const digits = jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0]!.split(":")[0]! : null;
    if (!digits) return { found: false };
    const byPhone = await prisma.creditCustomer.findFirst({ where: { organizationId, phone: digits } });
    if (!byPhone) return { found: false };
    // Relie la fiche à ce contact, seulement si son numéro n'a pas changé entre-temps.
    await prisma.creditCustomer.updateMany({ where: { id: byPhone.id, organizationId, contactId: null, phone: digits }, data: { contactId } });
    customer = byPhone;
  }
  const lastPayment = await prisma.creditEntry.findFirst({
    where: { customerId: customer.id, kind: "PAYMENT", voidedAt: null },
    orderBy: { createdAt: "desc" },
    select: { amount: true, occurredOn: true },
  });
  return { found: true, customerId: customer.id, name: customer.name, balance: customer.balance, dueOn: customer.dueOn, lastPayment };
}

// ----- Bilan du soir -----

export interface CreditReportSnapshot {
  totalOwed: number;
  customersOwing: number;
  remindersSent: number;
  /** Tous les rappels sont partis pendant la période, toujours rien : au propriétaire d'appeler. */
  maxReached: Array<{ name: string; balance: number }>;
  /** Clients qui disent avoir payé pendant la période. */
  claims: Array<{ name: string; balance: number }>;
  /** La période commence avant minuit (événements survenus après le bilan d'hier). */
  sinceLastReport?: boolean;
}

/** Null si l'entreprise n'utilise pas le cahier de crédit. */
export async function creditReportSnapshot(organizationId: string, from: Date, to: Date): Promise<CreditReportSnapshot | null> {
  if (!(await prisma.creditCustomer.findFirst({ where: { organizationId }, select: { id: true } }))) return null;
  const [owing, remindersSent, maxReached, claims] = await Promise.all([
    prisma.creditCustomer.aggregate({ where: { organizationId, balance: { gt: 0 } }, _sum: { balance: true }, _count: true }),
    prisma.creditReminder.count({ where: { organizationId, sentAt: { gte: from, lt: to } } }),
    prisma.creditCustomer.findMany({
      where: { organizationId, balance: { gt: 0 }, maxReachedAt: { gte: from, lt: to } },
      orderBy: { balance: "desc" },
      take: 5,
      select: { name: true, balance: true },
    }),
    prisma.creditCustomer.findMany({
      where: { organizationId, balance: { gt: 0 }, paymentClaimedAt: { gte: from, lt: to } },
      orderBy: { balance: "desc" },
      take: 5,
      select: { name: true, balance: true },
    }),
  ]);
  return { totalOwed: owing._sum.balance ?? 0, customersOwing: owing._count, remindersSent, maxReached, claims };
}

/** Début (minuit local) de la période d'un bilan de `days` jours. */
export function reportPeriodStart(now: Date, days: number, timezone: string): Date {
  const firstDay = addDays(formatLocalDate(now, timezone), -(Math.max(1, days) - 1));
  return zonedTimeToUtc(firstDay, "00:00", timezone) ?? new Date(now.getTime() - days * 24 * 3600_000);
}

// ----- Commandes WhatsApp du propriétaire -----

export interface OwnerCustomerCandidate {
  id: string;
  name: string;
  phone: string | null;
  balance: number;
}

export type OwnerCustomerResolution =
  | { kind: "none" }
  | { kind: "one"; customer: OwnerCustomerCandidate }
  | { kind: "many"; candidates: OwnerCustomerCandidate[] };

/** Retrouve un client par son nom (ou un numéro) dicté par le propriétaire. */
export async function resolveOwnerCustomer(organizationId: string, query: string): Promise<OwnerCustomerResolution> {
  const rows = await prisma.creditCustomer.findMany({ where: { organizationId }, select: { id: true, name: true, phone: true, balance: true } });
  const digits = query.replace(/\D/g, "");
  if (digits.length >= 8) {
    const phone = normalizeWhatsAppNumber(query);
    const byPhone = rows.filter((row) => row.phone && (row.phone === phone || row.phone.endsWith(digits)));
    if (byPhone.length === 1) return { kind: "one", customer: byPhone[0]! };
  }
  const wanted = normalizeName(query);
  if (!wanted) return { kind: "none" };
  const exact = rows.filter((row) => normalizeName(row.name) === wanted);
  if (exact.length === 1) return { kind: "one", customer: exact[0]! };
  if (exact.length > 1) return { kind: "many", candidates: exact.slice(0, 9) };
  const words = wanted.split(" ");
  const partial = rows.filter((row) => {
    const name = ` ${normalizeName(row.name)} `;
    return words.every((word) => name.includes(` ${word}`));
  });
  if (partial.length === 1) return { kind: "one", customer: partial[0]! };
  if (partial.length > 1) return { kind: "many", candidates: partial.sort((a, b) => b.balance - a.balance).slice(0, 9) };
  return { kind: "none" };
}

/** Plus gros débiteurs, pour « qui me doit ? ». */
export async function topDebtors(organizationId: string, take = 10) {
  const [rows, owing] = await Promise.all([
    prisma.creditCustomer.findMany({ where: { organizationId, balance: { gt: 0 } }, orderBy: { balance: "desc" }, take, select: { name: true, balance: true, maxReachedAt: true, paymentClaimedAt: true } }),
    prisma.creditCustomer.aggregate({ where: { organizationId, balance: { gt: 0 } }, _sum: { balance: true }, _count: true }),
  ]);
  return { rows, total: owing._sum.balance ?? 0, count: owing._count };
}

export { MAX_CREDIT_AMOUNT };
