import { getDashboardStats, type DashboardStats, type StatsPeriodDays } from "../analytics/stats.service.js";
import { addDays, formatLocalDate, zonedTimeToUtc } from "../appointments/availability.js";
import { env } from "../config/env.js";
import { prisma } from "../database/client.js";
import { formatDay } from "./notices.js";

/**
 * Le bilan envoyé au propriétaire sur WhatsApp : le soir à l'heure choisie, ou quand il le demande
 * (« combien j'ai vendu aujourd'hui ? »). Texte construit par le serveur à partir des vrais chiffres : aucune IA,
 * donc aucun chiffre inventé et aucun coût.
 */

export interface ReportQuestion {
  n: number;
  question: string | null;
  missing: string;
  contact: string;
}

export interface ReportData {
  days: StatsPeriodDays;
  /** Jour local du bilan (AAAA-MM-JJ). */
  today: string;
  organizationName: string;
  stats: Pick<DashboardStats, "conversations" | "messages" | "orders" | "appointments" | "pending" | "conversion" | "topProducts" | "unanswered">;
  /** Conversations où un client attend une personne (passage de main). */
  waitingForYou: number;
  appointmentsTomorrow: number;
}

const money = (amount: number) => `${new Intl.NumberFormat("fr-FR").format(amount).replace(/\s/g, " ")} FCFA`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count > 1 ? many : one}`;
const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Adresse du tableau de bord (comme les alertes WhatsApp) ; absente si non configurée. */
export const dashboardUrl = () => env.CLIENT_DASHBOARD_URL || null;

export function questionsOf(data: Pick<ReportData, "stats">): ReportQuestion[] {
  return data.stats.unanswered.items.map((item, index) => ({
    n: index + 1,
    question: item.question ? shorten(item.question.replace(/\s+/g, " ").replace(/^\[Transcription audio\]\s*/, "").trim(), 120) : null,
    missing: shorten(item.missing.replace(/\s+/g, " ").trim(), 100),
    contact: item.contact,
  }));
}

export function buildReportText(data: ReportData): string {
  const { stats } = data;
  const title = data.days === 1 ? `📊 *Bilan du ${formatDay(data.today)}*` : `📊 *Vos ${data.days} derniers jours*`;
  const when = data.days === 1 ? "aujourd'hui" : `sur ${data.days} jours`;
  const lines = [title, `_${data.organizationName}_`, ""];

  const clients = stats.conversion.activeConversations;
  if (clients === 0 && stats.orders.count === 0 && stats.appointments === 0) {
    lines.push(`😴 Journée calme : aucun client n'a écrit ${when}.`);
  } else {
    const fresh = stats.conversations.started;
    lines.push(`💬 *${plural(clients, "client")}* vous ${clients > 1 ? "ont" : "a"} écrit${fresh ? ` (dont ${plural(fresh, "nouveau", "nouveaux")})` : ""}. Votre agent a répondu *${stats.messages.byAssistant} fois*.`);
    if (stats.orders.count) {
      const paid = stats.orders.paidRevenue ? ` (${money(stats.orders.paidRevenue)} déjà payés)` : "";
      lines.push(`🛍️ *${plural(stats.orders.count, "commande")}*${stats.orders.revenue ? ` : ${money(stats.orders.revenue)}${paid}` : ""}`);
    } else {
      lines.push(`🛍️ Aucune commande ${when}.`);
    }
    if (stats.appointments) lines.push(`📅 *${plural(stats.appointments, "rendez-vous", "rendez-vous")}* pris ${when}`);
    const top = stats.topProducts[0];
    if (top && top.interested > 1) lines.push(`⭐ Le plus demandé : ${top.name} (${plural(top.interested, "client")})`);
  }

  const todo: string[] = [];
  if (data.waitingForYou) todo.push(`🙋 ${plural(data.waitingForYou, "client attend", "clients attendent")} une réponse de votre part`);
  if (stats.pending.newOrders) todo.push(`📦 ${plural(stats.pending.newOrders, "nouvelle commande", "nouvelles commandes")} à traiter`);
  if (stats.pending.unpaidOrders) todo.push(`💰 ${plural(stats.pending.unpaidOrders, "commande non payée", "commandes non payées")}`);
  if (data.appointmentsTomorrow) todo.push(`📅 Demain : ${plural(data.appointmentsTomorrow, "rendez-vous", "rendez-vous")}`);
  if (todo.length) lines.push("", "*À faire*", ...todo);

  const questions = questionsOf(data);
  if (questions.length) {
    lines.push("", "❓ *Votre agent n'a pas su répondre à :*");
    for (const question of questions) {
      lines.push(`${question.n}. ${question.question ? `« ${question.question} »` : capitalize(question.missing)} — ${question.contact}${question.question ? ` (il manquait : ${question.missing})` : ""}`);
    }
    lines.push(`👉 Répondez par exemple « 1 : ${exampleAnswer(questions[0]!)} » et votre agent retiendra la réponse.`);
  }

  const url = dashboardUrl();
  if (url) lines.push("", `Tableau de bord : ${url}`);
  return lines.join("\n");
}

function exampleAnswer(question: ReportQuestion) {
  return /livr/i.test(`${question.question ?? ""} ${question.missing}`) ? "la livraison coûte 1 000 F à Douala" : "voici la bonne réponse…";
}

/** Rassemble les chiffres du bilan. `days` = 1 pour aujourd'hui, 7 ou 30 pour une période. */
export async function collectReport(organizationId: string, days: StatsPeriodDays, now = new Date()): Promise<ReportData> {
  const [organization, settings, stats, waitingForYou] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
    prisma.aiSettings.findUnique({ where: { organizationId }, select: { businessTimezone: true } }),
    getDashboardStats(organizationId, days, now),
    prisma.conversation.count({ where: { organizationId, status: "HUMAN_HANDOFF" } }),
  ]);
  const timezone = settings?.businessTimezone || "Africa/Douala";
  const today = formatLocalDate(now, timezone);
  const tomorrow = addDays(today, 1);
  const from = zonedTimeToUtc(tomorrow, "00:00", timezone);
  const to = zonedTimeToUtc(addDays(tomorrow, 1), "00:00", timezone);
  const appointmentsTomorrow = from && to
    ? await prisma.appointment.count({ where: { organizationId, status: "BOOKED", startsAt: { gte: from, lt: to } } })
    : 0;
  return { days, today, organizationName: organization?.name ?? "Votre entreprise", stats, waitingForYou, appointmentsTomorrow };
}

/** Garde les questions numérotées du dernier bilan : « 2 : … » y répond ensuite. */
export async function rememberReportQuestions(organizationId: string, questions: ReportQuestion[]) {
  const value = questions.map(({ n, question, missing }) => ({ n, question, missing }));
  await prisma.ownerControlSettings.upsert({
    where: { organizationId },
    update: { lastReportQuestions: value },
    create: { organizationId, lastReportQuestions: value },
  });
}

export async function readReportQuestions(organizationId: string): Promise<Array<{ n: number; question: string | null; missing: string }>> {
  const row = await prisma.ownerControlSettings.findUnique({ where: { organizationId }, select: { lastReportQuestions: true } });
  const raw = Array.isArray(row?.lastReportQuestions) ? row.lastReportQuestions : [];
  return raw.flatMap((entry) => {
    const item = entry as { n?: unknown; question?: unknown; missing?: unknown };
    return typeof item.n === "number" && typeof item.missing === "string"
      ? [{ n: item.n, question: typeof item.question === "string" ? item.question : null, missing: item.missing }]
      : [];
  });
}
