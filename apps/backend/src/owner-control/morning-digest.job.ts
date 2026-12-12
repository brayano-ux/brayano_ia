import { addDays, formatLocalDate, formatLocalTime, isValidTimezone, zonedTimeToUtc } from "../appointments/availability.js";
import { prisma } from "../database/client.js";
import { formatAmount } from "../orders/order-logic.js";
import { listLowStock } from "../products/stock.service.js";
import { formatWhatsAppNumber } from "../shared/phone.js";
import { ownerRecipients } from "./owner-alerts.js";

/**
 * Résumé du matin : à l'heure choisie (7 h par défaut, heure locale), le propriétaire reçoit sur WhatsApp ce qui
 * l'attend aujourd'hui : rendez-vous du jour, commandes à livrer, clients qui attendent une réponse.
 * Une seule fois par jour ; rien n'est envoyé les jours où il n'y a rien à faire.
 */

export interface MorningDigestDeps {
  now?: Date;
  isConnected: (organizationId: string) => boolean;
  send: (organizationId: string, jid: string, text: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

export const DIGEST_HOURS = { min: 5, max: 12 } as const;
/** Après une coupure du serveur, on rattrape le résumé pendant 3 heures, pas au-delà (il ne serait plus « du matin »). */
const CATCH_UP_HOURS = 3;
const PAUSE_BETWEEN_SENDS_MS = 3_000;
const MAX_LINES = 8;

export interface MorningDigestData {
  business: string;
  today: string;
  appointments: Array<{ time: string; name: string | null; service: string | null; confirmed: boolean }> | null;
  deliveries: Array<{ name: string; items: string; status: "CONFIRMED" | "SHIPPED"; courier: string | null; total: number | null }>;
  newOrders: number;
  waiting: Array<{ name: string | null; phone: string | null }>;
  paymentsToCheck: number;
  /** Articles dont le stock compté est à leur seuil ou en dessous. */
  lowStock?: Array<{ name: string; quantity: number }>;
}

export function isDigestDue(input: { hour: number; localTime: string; today: string; lastDay: string | null }): boolean {
  if (input.lastDay === input.today) return false;
  const current = Number(input.localTime.slice(0, 2));
  return current >= input.hour && current < input.hour + CATCH_UP_HOURS;
}

function itemsText(items: unknown) {
  const list = (Array.isArray(items) ? items : []) as Array<{ quantity?: unknown; name?: unknown }>;
  const text = list.slice(0, 3).map((line) => `${typeof line.quantity === "number" ? line.quantity : 1} × ${typeof line.name === "string" ? line.name : "article"}`).join(", ");
  return list.length > 3 ? `${text}…` : text;
}

function more(total: number) {
  return total > MAX_LINES ? `\n… et ${total - MAX_LINES} autre(s) dans le tableau de bord.` : "";
}

/** Vrai s'il y a quelque chose à dire ce matin. */
export function hasDigestContent(data: MorningDigestData) {
  return Boolean(data.appointments?.length || data.deliveries.length || data.newOrders || data.waiting.length || data.paymentsToCheck || data.lowStock?.length);
}

export function buildMorningDigestText(data: MorningDigestData): string {
  const day = new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${data.today}T12:00:00Z`));
  const parts: string[] = [`☀️ Bonjour ! Votre journée chez *${data.business}* — ${day}`];

  if (data.appointments) {
    parts.push(data.appointments.length
      ? `📅 *Rendez-vous aujourd'hui (${data.appointments.length})*\n${data.appointments.slice(0, MAX_LINES).map((entry) => `• ${entry.time} — ${entry.name ?? "Client"}${entry.service ? ` (${entry.service})` : ""}${entry.confirmed ? " ✅" : ""}`).join("\n")}${more(data.appointments.length)}`
      : "📅 Aucun rendez-vous aujourd'hui.");
  }

  if (data.deliveries.length || data.newOrders) {
    const lines = data.deliveries.slice(0, MAX_LINES).map((order) => {
      const state = order.status === "SHIPPED" ? `en route${order.courier ? ` avec ${order.courier}` : ""}` : "à préparer";
      return `• ${order.name} — ${order.items || "commande"}${order.total ? ` · ${formatAmount(order.total)}` : ""} · ${state}`;
    });
    const block = data.deliveries.length ? [`🛵 *Commandes à livrer (${data.deliveries.length})*\n${lines.join("\n")}${more(data.deliveries.length)}`] : [];
    if (data.newOrders) block.push(`🆕 ${data.newOrders} nouvelle${data.newOrders > 1 ? "s" : ""} commande${data.newOrders > 1 ? "s" : ""} à confirmer.`);
    parts.push(block.join("\n"));
  }

  if (data.waiting.length) {
    parts.push(`🙋 *Clients qui attendent votre réponse (${data.waiting.length})*\n${data.waiting.slice(0, MAX_LINES).map((entry) => `• ${[entry.name, entry.phone ? formatWhatsAppNumber(entry.phone) : null].filter(Boolean).join(" · ") || "Client"}`).join("\n")}${more(data.waiting.length)}`);
  }
  if (data.paymentsToCheck) {
    parts.push(`🧾 ${data.paymentsToCheck} preuve${data.paymentsToCheck > 1 ? "s" : ""} de paiement à vérifier.`);
  }

  if (data.lowStock?.length) {
    parts.push(`📦 *Stock à refaire (${data.lowStock.length})*\n${data.lowStock.slice(0, MAX_LINES).map((item) => `• ${item.name} : ${item.quantity > 0 ? `plus que ${item.quantity}` : "épuisé"}`).join("\n")}${more(data.lowStock.length)}`);
  }

  parts.push("Bonne journée ! Écrivez « mes rendez-vous de demain » ou « aide » pour la suite.");
  return parts.join("\n\n");
}

function leadName(leadData: unknown): string | null {
  if (!leadData || typeof leadData !== "object" || Array.isArray(leadData)) return null;
  const name = (leadData as Record<string, unknown>).name;
  return typeof name === "string" && name.trim() ? name.trim() : null;
}

export async function collectMorningDigest(organizationId: string, now: Date, timezone: string): Promise<MorningDigestData> {
  const today = formatLocalDate(now, timezone);
  const [organization, agenda, deliveries, newOrders, waiting, paymentsToCheck, lowStock] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
    prisma.appointmentSettings.findUnique({ where: { organizationId }, select: { enabled: true, timezone: true } }),
    prisma.order.findMany({
      where: { organizationId, status: { in: ["CONFIRMED", "SHIPPED"] } },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: { customerName: true, items: true, status: true, total: true, courier: { select: { name: true } } },
    }),
    prisma.order.count({ where: { organizationId, status: "NEW" } }),
    prisma.conversation.findMany({
      where: { organizationId, status: "HUMAN_HANDOFF" },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: { leadData: true, contact: { select: { displayName: true, whatsappJid: true } } },
    }),
    prisma.conversation.count({ where: { organizationId, paymentCheckPending: true } }),
    listLowStock(organizationId),
  ]);

  let appointments: MorningDigestData["appointments"] = null;
  if (agenda?.enabled) {
    const agendaTz = isValidTimezone(agenda.timezone) ? agenda.timezone : timezone;
    const agendaToday = formatLocalDate(now, agendaTz);
    const from = zonedTimeToUtc(agendaToday, "00:00", agendaTz);
    const to = zonedTimeToUtc(addDays(agendaToday, 1), "00:00", agendaTz);
    const rows = from && to
      ? await prisma.appointment.findMany({
          where: { organizationId, status: "BOOKED", startsAt: { gte: from, lt: to } },
          orderBy: { startsAt: "asc" },
          take: 50,
          select: { startsAt: true, contactName: true, service: true, confirmedAt: true },
        })
      : [];
    appointments = rows.map((row) => ({ time: formatLocalTime(row.startsAt, agendaTz), name: row.contactName, service: row.service, confirmed: Boolean(row.confirmedAt) }));
  }

  return {
    business: organization?.name ?? "votre entreprise",
    today,
    appointments,
    deliveries: deliveries.map((order) => ({
      name: order.customerName,
      items: itemsText(order.items),
      status: order.status as "CONFIRMED" | "SHIPPED",
      courier: order.courier?.name ?? null,
      total: order.total,
    })),
    newOrders,
    waiting: waiting.map((conversation) => {
      const jid = conversation.contact.whatsappJid;
      return {
        name: leadName(conversation.leadData) ?? conversation.contact.displayName ?? null,
        phone: jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0]! : null,
      };
    }),
    paymentsToCheck,
    lowStock,
  };
}

/** Réserve le résumé du jour : un seul envoi, même si deux serveurs tournent en même temps. */
async function claimDigestDay(organizationId: string, today: string): Promise<boolean> {
  const claimed = await prisma.ownerControlSettings.updateMany({
    where: { organizationId, OR: [{ morningDigestLastDay: null }, { morningDigestLastDay: { not: today } }] },
    data: { morningDigestLastDay: today },
  });
  if (claimed.count) return true;
  if (await prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { organizationId: true } })) return false;
  try {
    await prisma.ownerControlSettings.create({ data: { organizationId, morningDigestLastDay: today } });
    return true;
  } catch {
    return false;
  }
}

/** Envoie les résumés du matin dus. Ne lève jamais. Renvoie le nombre d'entreprises servies. */
export async function runMorningDigests(deps: MorningDigestDeps): Promise<number> {
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let served = 0;

  const organizations = await prisma.organization.findMany({
    where: {
      platformSuspended: false,
      OR: [{ managerNumbers: { some: {} } }, { ownerControl: { is: { selfChatEnabled: true } } }],
      NOT: { ownerControl: { is: { morningDigestEnabled: false } } },
    },
    select: { id: true, ownerControl: { select: { morningDigestHour: true, morningDigestLastDay: true } }, aiSettings: { select: { businessTimezone: true } } },
  });

  for (const organization of organizations) {
    try {
      const timezone = organization.aiSettings?.businessTimezone && isValidTimezone(organization.aiSettings.businessTimezone) ? organization.aiSettings.businessTimezone : "Africa/Douala";
      const today = formatLocalDate(now, timezone);
      const due = isDigestDue({
        hour: organization.ownerControl?.morningDigestHour ?? 7,
        localTime: formatLocalTime(now, timezone),
        today,
        lastDay: organization.ownerControl?.morningDigestLastDay ?? null,
      });
      if (!due || !deps.isConnected(organization.id)) continue;
      const recipients = await ownerRecipients(organization.id);
      if (!recipients.length) continue;

      const data = await collectMorningDigest(organization.id, now, timezone);
      if (!(await claimDigestDay(organization.id, today))) continue;
      if (!hasDigestContent(data)) continue; // journée vide : on ne dérange pas

      const text = buildMorningDigestText(data);
      let delivered = 0;
      for (const [index, jid] of recipients.entries()) {
        if (index) await sleep(PAUSE_BETWEEN_SENDS_MS);
        try {
          await deps.send(organization.id, jid, text);
          delivered += 1;
        } catch (error) {
          console.error(`❌ [org:${organization.id}] Résumé du matin non envoyé à un numéro :`, (error as Error)?.message ?? error);
        }
      }
      if (delivered) served += 1;
    } catch (error) {
      console.error(`❌ [org:${organization.id}] Résumé du matin impossible :`, error);
    }
  }
  return served;
}
