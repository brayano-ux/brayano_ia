import { isGoodTimeToFollowUp, type BusinessHoursConfig } from "../ai/business-hours.js";
import { formatLocalDate, zonedTimeToUtc, type WorkingHours } from "../appointments/availability.js";
import { getOrganizationFeatures } from "../billing/subscription.service.js";
import { isReconnectCooldownActive, pickDelayMs } from "../broadcasts/broadcast-rules.js";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import type { JobDeps } from "../jobs/follow-ups.js";

/**
 * Relance des clients inactifs : un client qui a déjà commandé mais n'a rien acheté ni écrit depuis N jours reçoit
 * UN message chaleureux, avec l'offre choisie par le commerçant. Une seule relance par période d'inactivité,
 * peu à la fois, aux heures d'ouverture, jamais à quelqu'un qui a dit STOP. Pas d'IA : le texte est fixe.
 */
export const WINBACK_LIMITS = { perRunPerOrganization: 3, perDay: 15 } as const;

export interface WinbackDeps extends JobDeps {
  random?: () => number;
}

export function buildWinbackText(input: { name: string | null; business: string; offer: string | null }): string {
  const first = input.name?.trim().split(/\s+/)[0];
  const hello = first ? `Bonjour ${first} 👋` : "Bonjour 👋";
  const offer = input.offer?.trim() ? `\n🎁 Pour votre retour : *${input.offer.trim()}*.` : "";
  return `${hello}\nÇa fait un moment ! Toute l'équipe de *${input.business}* pense à vous.${offer}\nRépondez à ce message pour voir nos nouveautés. (Écrivez STOP pour ne plus recevoir ce type de message.)`;
}

function businessHoursOf(settings: { businessHoursEnabled: boolean; businessHours: unknown; businessTimezone: string; closedMessage: string | null }): BusinessHoursConfig {
  return {
    enabled: settings.businessHoursEnabled,
    timezone: settings.businessTimezone,
    hours: (settings.businessHours && typeof settings.businessHours === "object" ? settings.businessHours : {}) as WorkingHours,
    closedMessage: settings.closedMessage,
  };
}

interface Candidate {
  contact_jid: string;
  conversation_id: string;
  customer_name: string | null;
}

/** Clients inactifs depuis `days` jours : dernière commande et dernier message plus anciens, pas encore relancés depuis. */
async function findInactive(organizationId: string, days: number, now: Date, take: number): Promise<Candidate[]> {
  const cutoff = new Date(now.getTime() - days * 24 * 3600_000);
  return prisma.$queryRaw<Candidate[]>`
    WITH last_orders AS (
      SELECT o.contact_jid, MAX(o.created_at) AS last_order_at,
             (ARRAY_AGG(o.customer_name ORDER BY o.created_at DESC))[1] AS customer_name
      FROM orders o
      WHERE o.organization_id = ${organizationId} AND o.contact_jid IS NOT NULL AND o.status <> 'CANCELLED'
      GROUP BY o.contact_jid
    )
    SELECT lo.contact_jid, cv.id AS conversation_id, lo.customer_name
    FROM last_orders lo
    JOIN contacts c ON c.organization_id = ${organizationId} AND c.whatsapp_jid = lo.contact_jid AND c.opted_out = false
    JOIN LATERAL (
      SELECT id, last_inbound_at FROM conversations
      WHERE organization_id = ${organizationId} AND contact_id = c.id
      ORDER BY updated_at DESC LIMIT 1
    ) cv ON true
    WHERE lo.last_order_at < ${cutoff}
      AND (cv.last_inbound_at IS NULL OR cv.last_inbound_at < ${cutoff})
      AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.conversation_id = cv.id AND m.created_at >= ${cutoff}
      )
      AND NOT EXISTS (
        SELECT 1 FROM customer_winbacks w
        WHERE w.organization_id = ${organizationId} AND w.contact_jid = lo.contact_jid AND w.sent_at >= lo.last_order_at
      )
    ORDER BY lo.last_order_at DESC
    LIMIT ${take}`;
}

/** Envoie les relances dues. Ne lève jamais. Renvoie le nombre de messages envoyés. */
export async function runWinbacks(deps: WinbackDeps): Promise<number> {
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  let sent = 0;

  const rows = await prisma.loyaltySettings.findMany({
    where: { winbackEnabled: true, organization: { platformSuspended: false } },
    include: { organization: { select: { name: true, aiSettings: { select: { businessHoursEnabled: true, businessHours: true, businessTimezone: true, closedMessage: true } } } } },
  });

  for (const row of rows) {
    const { organizationId } = row;
    try {
      if (!deps.isConnected(organizationId)) continue;
      if (!(await getOrganizationFeatures(organizationId)).followUps) continue;
      if (await prisma.broadcast.count({ where: { organizationId, status: "SENDING" } })) continue;
      const account = await prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { lastConnectedAt: true } });
      if (isReconnectCooldownActive(account?.lastConnectedAt ?? null, now)) continue;
      const ai = row.organization.aiSettings;
      const timezone = ai?.businessTimezone || "Africa/Douala";
      if (!isGoodTimeToFollowUp(ai ? businessHoursOf(ai) : null, now, timezone)) continue;

      const midnight = zonedTimeToUtc(formatLocalDate(now, timezone), "00:00", timezone) ?? new Date(now.getTime() - 24 * 3600_000);
      const sentToday = await prisma.customerWinback.count({ where: { organizationId, sentAt: { gte: midnight } } });
      const budget = Math.min(WINBACK_LIMITS.perRunPerOrganization, WINBACK_LIMITS.perDay - sentToday);
      if (budget <= 0) continue;

      const candidates = await findInactive(organizationId, row.winbackDays, now, budget);
      let sentHere = 0;
      for (const candidate of candidates) {
        if (sentHere > 0) {
          await sleep(pickDelayMs(random()));
          const fresh = await prisma.loyaltySettings.findUnique({ where: { organizationId }, select: { winbackEnabled: true } });
          if (!fresh?.winbackEnabled || !deps.isConnected(organizationId)) break;
        }
        const text = buildWinbackText({ name: candidate.customer_name, business: row.organization.name, offer: row.winbackOffer });
        const ok = await withConversationSendLock(candidate.conversation_id, async () => {
          // Le client a pu écrire pendant la pause : on ne le relance pas.
          const recent = await prisma.message.count({ where: { conversationId: candidate.conversation_id, createdAt: { gte: new Date(now.getTime() - row.winbackDays * 24 * 3600_000) } } });
          if (recent) return false;
          await deps.send(organizationId, candidate.contact_jid, text);
          await prisma.customerWinback.create({ data: { organizationId, contactJid: candidate.contact_jid, offer: row.winbackOffer, sentAt: now } });
          await recordOutboundMessage({ conversationId: candidate.conversation_id, text, author: "HUMAN", aiMeta: { kind: "winback" }, createdAt: new Date(Math.max(now.getTime(), Date.now())) }).catch(() => undefined);
          return true;
        }).catch((error) => {
          console.error(`❌ [org:${organizationId}] Relance d'un client inactif impossible :`, error);
          return false;
        });
        if (ok) {
          sentHere += 1;
          sent += 1;
        }
      }
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Relances des clients inactifs impossibles :`, error);
    }
  }
  return sent;
}
