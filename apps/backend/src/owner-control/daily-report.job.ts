import { formatLocalDate, formatLocalTime } from "../appointments/availability.js";
import { prisma } from "../database/client.js";
import { buildReportText, collectReport, questionsOf, rememberReportQuestions } from "./report.js";

/**
 * Bilan du soir : chaque jour à l'heure choisie (20 h par défaut, heure locale de l'entreprise), le bilan part sur
 * WhatsApp vers les numéros de gestion, et dans la discussion « Moi » si elle est activée. Une seule fois par jour.
 */

export interface DailyReportDeps {
  now?: Date;
  isConnected: (organizationId: string) => boolean;
  send: (organizationId: string, jid: string, text: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** Après une coupure du serveur, on rattrape le bilan pendant 3 heures ; au-delà il serait envoyé en pleine nuit. */
const CATCH_UP_HOURS = 3;
const PAUSE_BETWEEN_SENDS_MS = 3_000;

export function isReportDue(input: { hour: number; localTime: string; today: string; lastDay: string | null }): boolean {
  if (input.lastDay === input.today) return false;
  const currentHour = Number(input.localTime.slice(0, 2));
  return currentHour >= input.hour && currentHour < input.hour + CATCH_UP_HOURS;
}

/** Envoie les bilans dus. Ne lève jamais. Renvoie le nombre d'entreprises servies. */
export async function runDailyReports(deps: DailyReportDeps): Promise<number> {
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let served = 0;

  const organizations = await prisma.organization.findMany({
    where: {
      platformSuspended: false,
      OR: [{ managerNumbers: { some: {} } }, { ownerControl: { is: { selfChatEnabled: true } } }],
      NOT: { ownerControl: { is: { dailyReportEnabled: false } } },
    },
    select: {
      id: true,
      ownerControl: true,
      aiSettings: { select: { businessTimezone: true } },
      managerNumbers: { select: { whatsappNumber: true } },
      whatsappAccounts: { select: { phoneNumber: true }, take: 1 },
    },
  });

  for (const organization of organizations) {
    try {
      const timezone = organization.aiSettings?.businessTimezone || "Africa/Douala";
      const today = formatLocalDate(now, timezone);
      const due = isReportDue({
        hour: organization.ownerControl?.dailyReportHour ?? 20,
        localTime: formatLocalTime(now, timezone),
        today,
        lastDay: organization.ownerControl?.dailyReportLastDay ?? null,
      });
      if (!due || !deps.isConnected(organization.id)) continue;

      const recipients = organization.managerNumbers.map((row) => `${row.whatsappNumber}@s.whatsapp.net`);
      const ownNumber = organization.whatsappAccounts[0]?.phoneNumber?.replace(/\D/g, "");
      if (organization.ownerControl?.selfChatEnabled && ownNumber) recipients.push(`${ownNumber}@s.whatsapp.net`);
      if (!recipients.length) continue;

      const data = await collectReport(organization.id, 1, now);
      const text = buildReportText(data);
      // Noté avant l'envoi : un redémarrage pendant l'envoi ne doit pas produire un second bilan.
      await prisma.ownerControlSettings.upsert({
        where: { organizationId: organization.id },
        update: { dailyReportLastDay: today },
        create: { organizationId: organization.id, dailyReportLastDay: today },
      });
      await rememberReportQuestions(organization.id, questionsOf(data));

      let delivered = 0;
      for (const [index, jid] of recipients.entries()) {
        if (index) await sleep(PAUSE_BETWEEN_SENDS_MS);
        try {
          await deps.send(organization.id, jid, text);
          delivered += 1;
        } catch (error) {
          console.error(`❌ [org:${organization.id}] Bilan du soir non envoyé à un numéro :`, (error as Error)?.message ?? error);
        }
      }
      if (delivered) served += 1;
    } catch (error) {
      console.error(`❌ [org:${organization.id}] Bilan du soir impossible :`, error);
    }
  }
  return served;
}
