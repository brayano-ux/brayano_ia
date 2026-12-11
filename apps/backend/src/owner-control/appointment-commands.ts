import { z } from "zod";
import { addDays, formatLocalDate, zonedTimeToUtc } from "../appointments/availability.js";
import { decideBooking, formatSlotLabel } from "../appointments/booking.js";
import { getAppointmentSettings, loadBusy, runInAgendaTransaction, toAgendaConfig } from "../appointments/appointments.service.js";
import { linkCustomerByPhone, messageAppointmentCustomer } from "../appointments/appointment-messages.js";
import { prisma } from "../database/client.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber } from "../shared/phone.js";

/**
 * Agenda tenu par WhatsApp : « mets Paul jeudi à 10 h », « mes rendez-vous de demain », « annule le rendez-vous de Awa ».
 * L'IA ne fait que lire le nom, la date et l'heure ; le serveur vérifie le créneau (mêmes règles que l'agenda) et écrit.
 */

const day = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().trim().regex(/^\d{1,2}:\d{2}$/);
const customer = z.string().trim().min(1).max(60);

export const appointmentActionSchemas = [
  z.object({ type: z.literal("book_appointment"), customer, date: day, time, phone: z.string().trim().max(30).nullish(), service: z.string().trim().max(120).nullish() }),
  z.object({ type: z.literal("list_appointments"), date: day.nullish() }),
  z.object({ type: z.literal("cancel_appointment"), customer, date: day.nullish() }),
  z.object({ type: z.literal("move_appointment"), customer, fromDate: day.nullish(), date: day, time }),
  z.object({ type: z.literal("set_appointment_phone"), customer, phone: z.string().trim().min(6).max(30) }),
] as const;

export type AppointmentAction =
  | z.infer<(typeof appointmentActionSchemas)[0]>
  | z.infer<(typeof appointmentActionSchemas)[1]>
  | z.infer<(typeof appointmentActionSchemas)[2]>
  | z.infer<(typeof appointmentActionSchemas)[3]>
  | z.infer<(typeof appointmentActionSchemas)[4]>;

export const APPOINTMENT_ACTION_TYPES = new Set(["book_appointment", "list_appointments", "cancel_appointment", "move_appointment", "set_appointment_phone"]);

/** Les 8 prochains jours avec leur nom : l'IA n'a pas à calculer « jeudi » toute seule. */
export function appointmentPrompt(today: string): string {
  const days = Array.from({ length: 8 }, (_, index) => {
    const date = addDays(today, index);
    const name = new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${date}T12:00:00Z`));
    return `${name} = ${date}${index === 0 ? " (aujourd'hui)" : index === 1 ? " (demain)" : ""}`;
  });
  return `- {"type":"book_appointment","customer":"Paul","date":"AAAA-MM-JJ","time":"10:00","phone":null,"service":null} : AGENDA, prendre un rendez-vous pour un client (« mets Paul jeudi à 10 h », « rdv Awa demain 15h30 pour une tresse »). "time" en 24 h ; "phone" = son numéro s'il le donne ; "service" = la prestation si elle est dite.
- {"type":"list_appointments","date":"AAAA-MM-JJ"} : voir les rendez-vous d'un jour (« mes rendez-vous de demain ») ; date null = aujourd'hui et demain.
- {"type":"cancel_appointment","customer":"Awa","date":null} : annuler le prochain rendez-vous d'un client ("date" seulement si le propriétaire la précise).
- {"type":"move_appointment","customer":"Paul","fromDate":null,"date":"AAAA-MM-JJ","time":"11:00"} : déplacer le prochain rendez-vous d'un client à une nouvelle date et heure.
- {"type":"set_appointment_phone","customer":"Paul","phone":"690112233"} : donner le numéro WhatsApp d'un client qui a déjà un rendez-vous (« le numéro de Paul est 690112233 »). Aussi quand le propriétaire envoie juste un numéro juste après un book_appointment sans numéro : c'est le numéro de ce client.
  Jours à venir : ${days.join(" ; ")}. Si le jour ou l'heure d'un rendez-vous ne sont pas clairs, ne fais pas l'action : demande-les dans "message".`;
}

interface Scope {
  organizationId: string;
  now: Date;
}

const NOT_ENABLED = "📅 Votre agenda n'est pas activé. Activez-le dans le tableau de bord (page « Rendez-vous ») pour que je puisse gérer vos rendez-vous.";

function dayLabel(date: string) {
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${date}T12:00:00Z`));
}

async function loadAgenda(organizationId: string) {
  const row = await getAppointmentSettings(organizationId);
  return row.enabled ? { row, config: toAgendaConfig(row) } : null;
}

/** Bornes UTC d'une journée locale. */
function dayBounds(date: string, timezone: string) {
  const from = zonedTimeToUtc(date, "00:00", timezone) ?? new Date(`${date}T00:00:00Z`);
  const to = zonedTimeToUtc(addDays(date, 1), "00:00", timezone) ?? new Date(from.getTime() + 24 * 3600_000);
  return { from, to };
}

/** Prochains rendez-vous dont le nom ressemble à celui dicté (et du jour donné, s'il l'est). */
async function findByCustomer(organizationId: string, name: string, date: string | null | undefined, timezone: string, now: Date) {
  const bounds = date ? dayBounds(date, timezone) : null;
  return prisma.appointment.findMany({
    where: {
      organizationId,
      status: "BOOKED",
      contactName: { contains: name.trim(), mode: "insensitive" },
      startsAt: bounds ? { gte: bounds.from, lt: bounds.to } : { gte: now },
    },
    orderBy: { startsAt: "asc" },
    take: 5,
  });
}

function pickOne(list: Awaited<ReturnType<typeof findByCustomer>>, name: string, timezone: string): { one: (typeof list)[number] } | { reply: string } {
  if (!list.length) return { reply: `❓ Je ne trouve aucun rendez-vous à venir pour « ${name} ». Écrivez « mes rendez-vous » pour voir la liste.` };
  const distinct = new Set(list.map((entry) => (entry.contactName ?? "").toLowerCase()));
  if (list.length > 1 && distinct.size > 1) {
    return { reply: `❓ Plusieurs rendez-vous correspondent :\n${list.map((entry) => `• *${entry.contactName}* — ${formatSlotLabel(entry.startsAt, timezone)}`).join("\n")}\nRedonnez le nom complet ou le jour.` };
  }
  return { one: list[0]! };
}

function alternativesText(alternatives: Array<{ startsAt: Date }>, timezone: string) {
  return alternatives.length
    ? `\nCréneaux libres les plus proches :\n${alternatives.map((slot) => `• ${formatSlotLabel(slot.startsAt, timezone)}`).join("\n")}`
    : "\nAucun autre créneau libre dans les 14 prochains jours.";
}

/** Phrase ajoutée à la réponse : le client a-t-il été prévenu ? */
function toldCustomer(sent: boolean, linked: boolean) {
  if (sent) return "\n📲 Le client a été prévenu sur WhatsApp.";
  return linked ? "\n⚠️ Le client n'a pas pu être prévenu (WhatsApp déconnecté ou client désabonné) : pensez à le faire." : "\nPensez à prévenir votre client (je n'ai pas son numéro).";
}

const askPhone = (name: string) =>
  `\n📱 Quel est le numéro WhatsApp de ${name} ? Envoyez-le moi (ex. « 690112233 ») : il recevra la confirmation et un rappel la veille.`;

export async function executeAppointmentAction(scope: Scope, action: AppointmentAction): Promise<string> {
  const agenda = await loadAgenda(scope.organizationId);
  if (!agenda) return NOT_ENABLED;
  const { config, row } = agenda;
  const tz = config.timezone;
  const today = formatLocalDate(scope.now, tz);

  switch (action.type) {
    case "list_appointments": {
      const dates = action.date ? [action.date] : [today, addDays(today, 1)];
      const sections: string[] = [];
      for (const date of dates) {
        const { from, to } = dayBounds(date, tz);
        const rows = await prisma.appointment.findMany({
          where: { organizationId: scope.organizationId, status: "BOOKED", startsAt: { gte: from, lt: to } },
          orderBy: { startsAt: "asc" },
          take: 30,
        });
        const title = `📅 *${date === today ? "Aujourd'hui" : date === addDays(today, 1) ? "Demain" : dayLabel(date)}*`;
        sections.push(rows.length
          ? `${title}\n${rows.map((entry) => `• ${formatSlotLabel(entry.startsAt, tz).split(" ").pop()} — *${entry.contactName ?? "Client"}*${entry.service ? ` (${entry.service})` : ""}${entry.contactPhone ? ` · ${formatWhatsAppNumber(entry.contactPhone)}` : ""}${entry.confirmedAt ? " ✅ confirmé" : ""}`).join("\n")}`
          : `${title}\nAucun rendez-vous.`);
      }
      return sections.join("\n\n");
    }

    case "book_appointment": {
      let phone: string | null = null;
      if (action.phone) {
        phone = normalizeWhatsAppNumber(action.phone);
        if (!phone) return `❓ Le numéro « ${action.phone} » ne semble pas valide. Redonnez-le, par exemple « ${action.customer} 690112233 jeudi 10 h ».`;
      }
      const outcome = await runInAgendaTransaction(scope.organizationId, async (tx) => {
        const decision = decideBooking({
          request: { action: "book", date: action.date, time: action.time, ...(action.service ? { service: action.service } : {}) },
          config,
          now: scope.now,
          busy: await loadBusy(tx, scope.organizationId, action.date),
          contactUpcoming: null,
        });
        if (decision.kind !== "book") return { decision, created: null };
        const created = await tx.appointment.create({
          data: {
            organizationId: scope.organizationId,
            contactName: action.customer,
            contactPhone: phone,
            service: action.service || row.serviceLabel || null,
            startsAt: decision.startsAt,
            endsAt: decision.endsAt,
            source: "HUMAN",
          },
        });
        return { decision, created };
      });
      if (outcome.created) {
        const head = `✅ Rendez-vous noté : *${action.customer}* — *${formatSlotLabel(outcome.created.startsAt, tz)}*${outcome.created.service ? ` (${outcome.created.service})` : ""}.`;
        const link = await linkCustomerByPhone(scope.organizationId, phone).catch(() => null);
        if (!link) return head + askPhone(action.customer);
        const linked = await prisma.appointment.update({ where: { id: outcome.created.id }, data: { contactJid: link.contactJid, conversationId: link.conversationId } });
        const sent = await messageAppointmentCustomer(linked, "booked");
        return head + toldCustomer(sent, true);
      }
      if (outcome.decision.kind === "unavailable") return `⚠️ Ce créneau n'est pas disponible (hors horaires, déjà pris ou trop proche).${alternativesText(outcome.decision.alternatives, tz)}`;
      return "❓ Je n'ai pas compris la date ou l'heure. Écrivez par exemple « mets Paul jeudi à 10 h ».";
    }

    case "cancel_appointment": {
      const found = pickOne(await findByCustomer(scope.organizationId, action.customer, action.date, tz, scope.now), action.customer, tz);
      if ("reply" in found) return found.reply;
      const cancelled = await prisma.appointment.updateMany({ where: { id: found.one.id, organizationId: scope.organizationId, status: "BOOKED" }, data: { status: "CANCELLED" } });
      const sent = cancelled.count ? await messageAppointmentCustomer(found.one, "cancelled") : false;
      return `🗑️ Rendez-vous annulé : *${found.one.contactName}* — ${formatSlotLabel(found.one.startsAt, tz)}.${toldCustomer(sent, Boolean(found.one.conversationId))}`;
    }

    case "move_appointment": {
      const found = pickOne(await findByCustomer(scope.organizationId, action.customer, action.fromDate, tz, scope.now), action.customer, tz);
      if ("reply" in found) return found.reply;
      const current = found.one;
      const decision = await runInAgendaTransaction(scope.organizationId, async (tx) => {
        const result = decideBooking({
          request: { action: "reschedule", date: action.date, time: action.time },
          config,
          now: scope.now,
          busy: await loadBusy(tx, scope.organizationId, action.date),
          contactUpcoming: { id: current.id, startsAt: current.startsAt, endsAt: current.endsAt },
        });
        if (result.kind === "reschedule") {
          await tx.appointment.update({ where: { id: current.id }, data: { startsAt: result.startsAt, endsAt: result.endsAt, reminderSentAt: null, sameDayReminderSentAt: null, confirmedAt: null } });
        }
        return result;
      });
      if (decision.kind === "reschedule") {
        const sent = await messageAppointmentCustomer({ ...current, startsAt: decision.startsAt }, "moved", current.startsAt);
        return `✅ Rendez-vous de *${current.contactName}* déplacé : ${formatSlotLabel(current.startsAt, tz)} → *${formatSlotLabel(decision.startsAt, tz)}*.${toldCustomer(sent, Boolean(current.conversationId))}`;
      }
      if (decision.kind === "unavailable") return `⚠️ Ce créneau n'est pas disponible.${alternativesText(decision.alternatives, tz)}`;
      return "❓ Je n'ai pas compris la nouvelle date ou heure.";
    }

    case "set_appointment_phone": {
      const phone = normalizeWhatsAppNumber(action.phone);
      if (!phone) return `❓ Le numéro « ${action.phone} » ne semble pas valide. Redonnez-le, par exemple « 690112233 ».`;
      const found = pickOne(await findByCustomer(scope.organizationId, action.customer, null, tz, scope.now), action.customer, tz);
      if ("reply" in found) return found.reply;
      const link = await linkCustomerByPhone(scope.organizationId, phone);
      if (!link) return "⚠️ Je n'ai pas pu enregistrer ce numéro. Réessayez dans un instant.";
      const updated = await prisma.appointment.update({
        where: { id: found.one.id },
        data: { contactPhone: phone, contactJid: link.contactJid, conversationId: link.conversationId },
      });
      const sent = await messageAppointmentCustomer(updated, "booked");
      return `✅ Numéro de *${found.one.contactName}* enregistré (${formatWhatsAppNumber(phone)}) pour son rendez-vous du ${formatSlotLabel(found.one.startsAt, tz)}.${toldCustomer(sent, true)}`;
    }
  }
}
