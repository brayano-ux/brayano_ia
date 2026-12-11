import { pickDelayMs } from "../broadcasts/broadcast-rules.js";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import type { JobDeps } from "../jobs/follow-ups.js";
import { formatLocalTime, isValidTimezone } from "./availability.js";
import { formatSlotLabel } from "./booking.js";

/**
 * Rappel automatique au client la veille de son rendez-vous : moins de clients qui oublient de venir.
 * Pas d'IA (le message est fixe) ; seulement aux clients qui ont pris rendez-vous par WhatsApp, une seule fois.
 * Si le client répond (« je ne pourrai pas venir »), l'agent peut déplacer ou annuler comme d'habitude.
 */
export const APPOINTMENT_REMINDER_RULES = {
  /** Le rappel part au plus tôt 24 h avant le rendez-vous… */
  windowBeforeMs: 24 * 3600_000,
  /** …et au plus tard 2 h avant (trop tard ensuite pour être utile). */
  latestBeforeMs: 2 * 3600_000,
  /** Un rendez-vous pris moins de 12 h à l'avance n'a pas besoin de rappel : le client vient d'en parler. */
  minBookedAheadMs: 12 * 3600_000,
  /** Jamais la nuit (heure locale de l'agenda). */
  earliestHour: 7,
  latestHour: 21,
  perRunPerOrganization: 10,
} as const;

export interface AppointmentReminderDeps extends JobDeps {
  random?: () => number;
}

export function buildAppointmentReminderText(input: { name: string | null; business: string; startsAt: Date; timezone: string; service: string | null }): string {
  const hello = input.name?.trim() ? `Bonjour ${input.name.trim()} 👋` : "Bonjour 👋";
  const what = input.service?.trim() ? `votre rendez-vous (${input.service.trim()})` : "votre rendez-vous";
  return `${hello}\nPetit rappel de *${input.business}* : ${what} est prévu *${formatSlotLabel(input.startsAt, input.timezone)}*.\nRépondez *OUI* pour confirmer, ou *ANNULER* si vous ne pouvez pas venir. Pour changer d'horaire, écrivez-nous simplement. À bientôt !`;
}

/** Petit rappel du jour même, environ 2 h avant. */
export function buildSameDayReminderText(input: { name: string | null; business: string; startsAt: Date; timezone: string }): string {
  const name = input.name?.trim() ? ` ${input.name.trim().split(/\s+/)[0]}` : "";
  return `⏰ Bonjour${name}, à tout à l'heure ! Votre rendez-vous chez *${input.business}* est aujourd'hui à *${formatLocalTime(input.startsAt, input.timezone)}*.\nUn empêchement ? Répondez *ANNULER* pour libérer le créneau.`;
}

/** Rappel du jour même : environ 2 h avant (entre 2 h et 45 min avant), si le rendez-vous n'a pas été pris juste avant. */
export const SAME_DAY_REMINDER_RULES = {
  windowBeforeMs: 2 * 3600_000,
  latestBeforeMs: 45 * 60_000,
  /** Pris moins de 3 h avant : le client vient d'en parler, pas besoin de rappel. */
  minBookedAheadMs: 3 * 3600_000,
  /** Pas deux rappels coup sur coup : si celui de la veille vient de partir, on n'envoie pas celui du jour. */
  minGapAfterFirstMs: 4 * 3600_000,
} as const;

export function isSameDayReminderDue(appointment: { startsAt: Date; createdAt: Date; reminderSentAt: Date | null }, now: Date, timezone: string): boolean {
  const rules = SAME_DAY_REMINDER_RULES;
  const left = appointment.startsAt.getTime() - now.getTime();
  if (left > rules.windowBeforeMs || left < rules.latestBeforeMs) return false;
  if (appointment.startsAt.getTime() - appointment.createdAt.getTime() < rules.minBookedAheadMs) return false;
  if (appointment.reminderSentAt && now.getTime() - appointment.reminderSentAt.getTime() < rules.minGapAfterFirstMs) return false;
  const hour = Number(formatLocalTime(now, timezone).slice(0, 2));
  return hour >= APPOINTMENT_REMINDER_RULES.earliestHour && hour < APPOINTMENT_REMINDER_RULES.latestHour;
}

/** Vrai si le rappel de ce rendez-vous doit partir maintenant. */
export function isReminderDue(appointment: { startsAt: Date; createdAt: Date }, now: Date, timezone: string): boolean {
  const rules = APPOINTMENT_REMINDER_RULES;
  const left = appointment.startsAt.getTime() - now.getTime();
  if (left > rules.windowBeforeMs || left < rules.latestBeforeMs) return false;
  if (appointment.startsAt.getTime() - appointment.createdAt.getTime() < rules.minBookedAheadMs) return false;
  const hour = Number(formatLocalTime(now, timezone).slice(0, 2));
  return hour >= rules.earliestHour && hour < rules.latestHour;
}

/** Envoie les rappels dus. Ne lève jamais. Renvoie le nombre de rappels envoyés. */
export async function runAppointmentReminders(deps: AppointmentReminderDeps): Promise<number> {
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const rules = APPOINTMENT_REMINDER_RULES;
  let sent = 0;

  const agendas = await prisma.appointmentSettings.findMany({
    where: { enabled: true, OR: [{ remindersEnabled: true }, { sameDayReminder: true }], organization: { platformSuspended: false } },
    select: { organizationId: true, timezone: true, remindersEnabled: true, sameDayReminder: true, organization: { select: { name: true } } },
  });

  for (const agenda of agendas) {
    const { organizationId } = agenda;
    try {
      if (!deps.isConnected(organizationId)) continue;
      const timezone = isValidTimezone(agenda.timezone) ? agenda.timezone : "Africa/Douala";
      const candidates = await prisma.appointment.findMany({
        where: {
          organizationId,
          status: "BOOKED",
          OR: [
            ...(agenda.remindersEnabled ? [{ reminderSentAt: null }] : []),
            ...(agenda.sameDayReminder ? [{ sameDayReminderSentAt: null }] : []),
          ],
          contactJid: { not: null },
          conversationId: { not: null },
          startsAt: { gte: new Date(now.getTime() + SAME_DAY_REMINDER_RULES.latestBeforeMs), lte: new Date(now.getTime() + rules.windowBeforeMs) },
        },
        orderBy: { startsAt: "asc" },
        take: 50,
      });
      // La veille d'abord ; le jour même seulement si le rappel de la veille n'est pas dû à ce passage.
      const due = candidates
        .map((appointment) => ({
          appointment,
          step: agenda.remindersEnabled && !appointment.reminderSentAt && isReminderDue(appointment, now, timezone)
            ? ("eve" as const)
            : agenda.sameDayReminder && !appointment.sameDayReminderSentAt && isSameDayReminderDue(appointment, now, timezone)
              ? ("today" as const)
              : null,
        }))
        .filter((entry): entry is { appointment: (typeof candidates)[number]; step: "eve" | "today" } => entry.step !== null)
        .slice(0, rules.perRunPerOrganization);

      let sentHere = 0;
      for (const { appointment, step } of due) {
        if (sentHere > 0) {
          await sleep(pickDelayMs(random()));
          if (!deps.isConnected(organizationId)) break;
        }
        const contact = await prisma.contact.findUnique({
          where: { organizationId_whatsappJid: { organizationId, whatsappJid: appointment.contactJid! } },
          select: { optedOut: true, displayName: true },
        });
        if (contact?.optedOut) {
          await prisma.appointment.updateMany({ where: { id: appointment.id }, data: { reminderSentAt: appointment.reminderSentAt ?? now, sameDayReminderSentAt: now } });
          continue;
        }
        const name = appointment.contactName ?? contact?.displayName ?? null;
        const ok = await sendReminder(deps, {
          organizationId,
          appointmentId: appointment.id,
          conversationId: appointment.conversationId!,
          jid: appointment.contactJid!,
          step,
          text: step === "eve"
            ? buildAppointmentReminderText({ name, business: agenda.organization.name, startsAt: appointment.startsAt, timezone, service: appointment.service })
            : buildSameDayReminderText({ name, business: agenda.organization.name, startsAt: appointment.startsAt, timezone }),
          now,
        });
        if (ok) {
          sentHere += 1;
          sent += 1;
        }
      }
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Rappels de rendez-vous impossibles :`, error);
    }
  }
  return sent;
}

async function sendReminder(
  deps: AppointmentReminderDeps,
  input: { organizationId: string; appointmentId: string; conversationId: string; jid: string; step: "eve" | "today"; text: string; now: Date },
): Promise<boolean> {
  let claimed = false;
  let sentOut = false;
  try {
    return await withConversationSendLock(input.conversationId, async () => {
      // Réservation : un seul rappel, même si deux serveurs tournent en même temps. Relu sous le verrou :
      // le rendez-vous a pu être annulé ou déplacé entre-temps.
      const reserved = await prisma.appointment.updateMany({
        where: input.step === "eve"
          ? { id: input.appointmentId, organizationId: input.organizationId, status: "BOOKED", reminderSentAt: null }
          : { id: input.appointmentId, organizationId: input.organizationId, status: "BOOKED", sameDayReminderSentAt: null },
        data: input.step === "eve" ? { reminderSentAt: input.now } : { sameDayReminderSentAt: input.now },
      });
      if (!reserved.count) return false;
      claimed = true;
      await deps.send(input.organizationId, input.jid, input.text);
      sentOut = true;
      await recordOutboundMessage({
        conversationId: input.conversationId,
        text: input.text,
        author: "HUMAN",
        aiMeta: { kind: "appointment_reminder", step: input.step, appointmentId: input.appointmentId },
        createdAt: new Date(Math.max(input.now.getTime(), Date.now())),
      });
      return true;
    });
  } catch (error) {
    console.error(`❌ [org:${input.organizationId}] Rappel de rendez-vous ${sentOut ? "envoyé mais non enregistré" : "non envoyé"} :`, error);
    return sentOut;
  } finally {
    if (claimed && !sentOut) {
      // Rien n'est parti : on retentera au prochain passage.
      await prisma.appointment.updateMany({
        where: input.step === "eve" ? { id: input.appointmentId, reminderSentAt: input.now } : { id: input.appointmentId, sameDayReminderSentAt: input.now },
        data: input.step === "eve" ? { reminderSentAt: null } : { sameDayReminderSentAt: null },
      }).catch(() => undefined);
    }
  }
}
