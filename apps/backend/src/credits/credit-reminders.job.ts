import { isGoodTimeToFollowUp, type BusinessHoursConfig } from "../ai/business-hours.js";
import { formatLocalDate, zonedTimeToUtc, type WorkingHours } from "../appointments/availability.js";
import { getOrganizationFeatures } from "../billing/subscription.service.js";
import { effectiveBroadcastLimits, isReconnectCooldownActive, pickDelayMs, BROADCAST_LIMITS } from "../broadcasts/broadcast-rules.js";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import type { CreditCustomer } from "../generated/prisma/client.js";
import type { JobDeps } from "../jobs/follow-ups.js";
import { type CreditReminderSettings, isCreditLanguage, reminderDecision } from "./credit-rules.js";
import { buildReminderText } from "./credit-templates.js";
import { DEFAULT_TIMEZONE, loadLinkedContacts } from "./credits.service.js";

/**
 * Rappels automatiques du cahier de crédit. Le numéro WhatsApp de l'entreprise passe par une session non officielle :
 * on n'écrit qu'aux contacts qui ont déjà écrit, peu à la fois, avec des pauses, jamais pendant un message groupé
 * ni juste après une reconnexion. Pas d'IA : les rappels ne consomment pas les messages du forfait.
 */
export const CREDIT_REMINDER_LIMITS = {
  perRunPerOrganization: 5,
  perDay: 30,
  /** Pendant l'échauffement d'un numéro tout juste relié (voir BROADCAST_LIMITS.warmupWindowDays). */
  warmupPerDay: 5,
} as const;

export interface CreditReminderDeps extends JobDeps {
  /** Valeur entre 0 et 1 pour la pause entre deux envois (injectable pour les tests). */
  random?: () => number;
}

export interface CreditReminderRunResult {
  sent: number;
  skipped: number;
}

const CANDIDATE_PAGE_SIZE = 200;
/** Au plus 2 000 fiches examinées par entreprise et par passage. */
const CANDIDATE_PAGES = 10;

function businessHoursOf(settings: { businessHoursEnabled: boolean; businessHours: unknown; businessTimezone: string; closedMessage: string | null }): BusinessHoursConfig {
  return {
    enabled: settings.businessHoursEnabled,
    timezone: settings.businessTimezone,
    hours: (settings.businessHours && typeof settings.businessHours === "object" ? settings.businessHours : {}) as WorkingHours,
    closedMessage: settings.closedMessage,
  };
}

/** Envoie les rappels dus. Ne lève jamais : un problème sur une entreprise ou un client ne bloque pas les autres. */
export async function runCreditReminders(deps: CreditReminderDeps): Promise<CreditReminderRunResult> {
  const startedAt = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const result: CreditReminderRunResult = { sent: 0, skipped: 0 };

  const rows = await prisma.creditSettings.findMany({
    where: { remindersEnabled: true, organization: { platformSuspended: false } },
    include: {
      organization: {
        select: { name: true, aiSettings: { select: { businessHoursEnabled: true, businessHours: true, businessTimezone: true, closedMessage: true } } },
      },
    },
  });

  for (const row of rows) {
    const organizationId = row.organizationId;
    try {
      if (!deps.isConnected(organizationId)) continue;
      if (!(await getOrganizationFeatures(organizationId)).followUps) continue;
      if (await prisma.broadcast.count({ where: { organizationId, status: "SENDING" } })) continue;
      const account = await prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { lastConnectedAt: true, createdAt: true } });
      if (isReconnectCooldownActive(account?.lastConnectedAt ?? null, startedAt)) continue;
      const ai = row.organization.aiSettings;
      const timezone = ai?.businessTimezone || DEFAULT_TIMEZONE;
      if (!isGoodTimeToFollowUp(ai ? businessHoursOf(ai) : null, startedAt, timezone)) continue;

      const warmup = effectiveBroadcastLimits(account?.createdAt ?? null, startedAt).maxPerDay < BROADCAST_LIMITS.maxPerDay;
      const midnight = zonedTimeToUtc(formatLocalDate(startedAt, timezone), "00:00", timezone) ?? new Date(startedAt.getTime() - 24 * 3600_000);
      // Les rappels envoyés à la main depuis le téléphone du propriétaire ne comptent pas dans ce plafond.
      const sentToday = await prisma.creditReminder.count({ where: { organizationId, manual: false, sentAt: { gte: midnight } } });
      const budget = Math.min(CREDIT_REMINDER_LIMITS.perRunPerOrganization, (warmup ? CREDIT_REMINDER_LIMITS.warmupPerDay : CREDIT_REMINDER_LIMITS.perDay) - sentToday);
      if (budget <= 0) continue;

      const settings: CreditReminderSettings = {
        remindersEnabled: row.remindersEnabled,
        firstReminderAfterDays: row.firstReminderAfterDays,
        repeatEveryDays: row.repeatEveryDays,
        maxReminders: row.maxReminders,
        skipSundays: row.skipSundays,
      };

      // Fiches examinées par pages : les clients bloqués pour longtemps n'empêchent pas les rappels dus plus loin.
      const due: Array<{ customer: CreditCustomer; conversationId: string }> = [];
      for (let page = 0; page < CANDIDATE_PAGES && due.length < budget; page += 1) {
        const candidates = await prisma.creditCustomer.findMany({
          where: { organizationId, balance: { gt: 0 }, remindersPaused: false, contactId: { not: null }, reminderCount: { lt: settings.maxReminders } },
          orderBy: [{ lastReminderAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
          skip: page * CANDIDATE_PAGE_SIZE,
          take: CANDIDATE_PAGE_SIZE,
        });
        if (!candidates.length) break;
        const contacts = await loadLinkedContacts(organizationId, candidates.map((customer) => customer.contactId!), startedAt);
        for (const customer of candidates) {
          const contact = contacts.get(customer.contactId!) ?? null;
          if (!contact?.conversationId || !reminderDecision(customer, settings, contact, startedAt, timezone).due) continue;
          due.push({ customer, conversationId: contact.conversationId });
          if (due.length >= budget) break;
        }
        if (candidates.length < CANDIDATE_PAGE_SIZE) break;
      }

      let sentHere = 0;
      for (const { customer, conversationId } of due) {
        if (sentHere > 0) {
          // Pause aléatoire entre deux rappels de la même entreprise : pas de rafale.
          await sleep(pickDelayMs(random()));
          // Pendant la pause, le propriétaire a pu couper les relances ou lancer un message groupé.
          const [fresh, sending] = await Promise.all([
            prisma.creditSettings.findUnique({ where: { organizationId }, select: { remindersEnabled: true } }),
            prisma.broadcast.count({ where: { organizationId, status: "SENDING" } }),
          ]);
          if (!fresh?.remindersEnabled || sending || !deps.isConnected(organizationId)) break;
        }
        const sent = await sendReminder(deps, { organizationId, businessName: row.organization.name, settings, timezone, customerId: customer.id, conversationId });
        if (sent) {
          sentHere += 1;
          result.sent += 1;
        } else {
          result.skipped += 1;
        }
      }
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Rappels de crédit impossibles :`, error);
    }
  }
  return result;
}

async function sendReminder(
  deps: CreditReminderDeps,
  input: { organizationId: string; businessName: string; settings: CreditReminderSettings; timezone: string; customerId: string; conversationId: string },
): Promise<boolean> {
  const { organizationId, customerId, conversationId, settings } = input;
  let reserved: { previousCount: number; previousAt: Date | null; previousMax: Date | null; number: number; at: Date } | null = null;
  let sentOut = false;
  try {
    return await withConversationSendLock(conversationId, async () => {
      const now = deps.now ?? new Date();
      // Fiche et contact relus sous le verrou : montant, paiement, STOP ou message tout juste arrivé.
      const customer = await prisma.creditCustomer.findFirst({ where: { id: customerId, organizationId } });
      if (!customer?.contactId) return false;
      const contact = (await loadLinkedContacts(organizationId, [customer.contactId], now)).get(customer.contactId) ?? null;
      if (!contact || contact.conversationId !== conversationId) return false;
      if (!reminderDecision(customer, settings, contact, now, input.timezone).due) return false;

      const number = customer.reminderCount + 1;
      const claimed = await prisma.creditCustomer.updateMany({
        where: {
          id: customer.id,
          organizationId,
          reminderCount: customer.reminderCount,
          lastReminderAt: customer.lastReminderAt,
          balance: customer.balance,
          lastPaymentAt: customer.lastPaymentAt,
          paymentClaimedAt: customer.paymentClaimedAt,
          contactId: customer.contactId,
          remindersPaused: false,
        },
        data: { reminderCount: number, lastReminderAt: now, ...(number >= settings.maxReminders ? { maxReachedAt: now } : {}) },
      });
      if (!claimed.count) return false;
      reserved = { previousCount: customer.reminderCount, previousAt: customer.lastReminderAt, previousMax: customer.maxReachedAt, number, at: now };

      const text = buildReminderText({
        language: isCreditLanguage(customer.language) ? customer.language : "fr",
        business: input.businessName,
        amount: customer.balance,
        dueOn: customer.dueOn,
        number,
      });
      await deps.send(organizationId, contact.jid, text);
      sentOut = true;
      const recordedAt = new Date(Math.max(now.getTime(), Date.now()));
      await recordOutboundMessage({ conversationId, text, author: "HUMAN", aiMeta: { kind: "credit_reminder", number }, createdAt: recordedAt });
      await prisma.creditReminder.create({ data: { organizationId, customerId: customer.id, number, amount: customer.balance, text, sentAt: now } });
      return true;
    });
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Rappel de crédit ${sentOut ? "envoyé mais non enregistré" : "non envoyé"} :`, error);
    return sentOut;
  } finally {
    const r = reserved as { previousCount: number; previousAt: Date | null; previousMax: Date | null; number: number; at: Date } | null;
    if (r && !sentOut) {
      // Rien n'est parti : on rend la réservation pour un prochain passage.
      await prisma.creditCustomer.updateMany({
        where: { id: customerId, reminderCount: r.number, lastReminderAt: r.at },
        data: { reminderCount: r.previousCount, lastReminderAt: r.previousAt, maxReachedAt: r.previousMax },
      }).catch(() => undefined);
    }
  }
}
