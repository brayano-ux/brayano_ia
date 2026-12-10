import { getOrganizationFeatures, releaseAiResponse, reserveAiResponse, type AiResponseEntitlement } from "../billing/subscription.service.js";
import { getAiOrchestrator } from "../ai/ai.factory.js";
import { buildBusinessHoursPrompt, isGoodTimeToFollowUp, type BusinessHoursConfig } from "../ai/business-hours.js";
import { buildFollowUpInstruction, FOLLOW_UP_SKIP, isDueForFollowUp } from "../ai/follow-up.js";
import { loadMemorySections } from "../ai/memory.service.js";
import { buildSystemPrompt } from "../ai/prompt.js";
import type { WorkingHours } from "../appointments/availability.js";
import { withConversationSendLock } from "../conversations/conversation-send-lock.js";
import { getRecentHistoryForAi, recordOutboundMessage } from "../conversations/conversations.service.js";
import { prisma } from "../database/client.js";
import { buildCatalogIndexSection, selectCatalogForPrompt } from "../products/catalog-search.js";
import { listProductsForAssistant } from "../products/products.service.js";
import { loadNoticesSection } from "../owner-control/notices.js";

export interface JobDeps {
  now?: Date;
  isConnected: (organizationId: string) => boolean;
  send: (organizationId: string, jid: string, text: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** Une relance, puis une courte pause : pas de rafale de messages qui ferait bloquer le numéro. */
const PAUSE_BETWEEN_FOLLOW_UPS_MS = 6_000;
const MAX_FOLLOW_UPS_PER_RUN_PER_ORGANIZATION = 15;
/** Si l'IA échoue pour une conversation, on attend avant de réessayer (évite de rappeler l'IA toutes les 5 minutes). */
const RETRY_AFTER_FAILURE_MS = 60 * 60_000;
const failures = new Map<string, number>();

function businessHoursOf(settings: { businessHoursEnabled: boolean; businessHours: unknown; businessTimezone: string; closedMessage: string | null }): BusinessHoursConfig {
  return {
    enabled: settings.businessHoursEnabled,
    timezone: settings.businessTimezone,
    hours: (settings.businessHours && typeof settings.businessHours === "object" ? settings.businessHours : {}) as WorkingHours,
    closedMessage: settings.closedMessage,
  };
}

export interface FollowUpRunResult {
  sent: number;
  skipped: number;
}

/** Envoie les relances dues. Ne lève jamais : un problème sur une conversation ne bloque pas les autres. */
export async function runFollowUps(deps: JobDeps): Promise<FollowUpRunResult> {
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const result: FollowUpRunResult = { sent: 0, skipped: 0 };

  const candidates = await prisma.conversation.findMany({
    where: {
      status: "OPEN",
      aiEnabled: true,
      stage: "INTERESTED",
      contact: { optedOut: false },
      organization: { platformSuspended: false, aiSettings: { is: { followUpEnabled: true, aiEnabled: true } } },
    },
    include: {
      contact: true,
      organization: { include: { aiSettings: true } },
      messages: { orderBy: { createdAt: "desc" }, take: 1, select: { direction: true, author: true, createdAt: true, aiMeta: true } },
    },
    orderBy: { updatedAt: "asc" },
    take: 300,
  });

  // Un numéro de gestion (le téléphone du propriétaire, qui a souvent essayé l'agent avant) ne reçoit pas de relance :
  // ses messages ne sont plus enregistrés, l'ancienne conversation semblerait attendre une réponse pour toujours.
  const managerNumbers = new Set(
    (await prisma.managerNumber.findMany({
      where: { organizationId: { in: [...new Set(candidates.map((conversation) => conversation.organizationId))] } },
      select: { organizationId: true, whatsappNumber: true },
    })).map((row) => `${row.organizationId}|${row.whatsappNumber}`),
  );

  const sentPerOrganization = new Map<string, number>();
  for (const conversation of candidates) {
    const settings = conversation.organization.aiSettings;
    if (!settings) continue;
    const organizationId = conversation.organizationId;
    // Message du forfait réservé pour cette relance : rendu si elle ne part pas.
    let reservation: Extract<AiResponseEntitlement, { allowed: true }> | null = null;
    let delivered = false;
    try {
      const lastMessage = conversation.messages[0] ?? null;
      const due = isDueForFollowUp(
        { stage: conversation.stage, status: conversation.status, aiEnabled: conversation.aiEnabled, followUpCount: conversation.followUpCount, optedOut: conversation.contact.optedOut, lastMessage },
        { delayHours: settings.followUpDelayHours, max: settings.followUpMax },
        now,
      );
      if (!due || !lastMessage) continue;
      if (!conversation.contact.whatsappJid.endsWith("@s.whatsapp.net")) continue;
      if (managerNumbers.has(`${organizationId}|${conversation.contact.whatsappJid.split("@")[0]!.split(":")[0]}`)) continue;
      const hours = businessHoursOf(settings);
      if (!isGoodTimeToFollowUp(hours, now, settings.businessTimezone)) { result.skipped += 1; continue; }
      if (!deps.isConnected(organizationId)) { result.skipped += 1; continue; }
      if ((sentPerOrganization.get(organizationId) ?? 0) >= MAX_FOLLOW_UPS_PER_RUN_PER_ORGANIZATION) { result.skipped += 1; continue; }
      const failedAt = failures.get(conversation.id);
      if (failedAt && now.getTime() - failedAt < RETRY_AFTER_FAILURE_MS) { result.skipped += 1; continue; }

      // Forfait : les relances sont réservées aux forfaits qui les incluent, et comptent comme un message de l'assistant.
      if (!(await getOrganizationFeatures(organizationId)).followUps) { result.skipped += 1; continue; }
      const entitlement = await reserveAiResponse(organizationId);
      if (!entitlement.allowed) { result.skipped += 1; continue; }
      reservation = entitlement;

      const followUpNumber = conversation.followUpCount + 1;
      const lastClientMessage = await prisma.message.findFirst({
        where: { conversationId: conversation.id, direction: "INBOUND", type: "TEXT" },
        orderBy: { createdAt: "desc" },
        select: { content: true },
      });
      const [products, memory, noticesSection] = await Promise.all([
        listProductsForAssistant(organizationId),
        loadMemorySections(organizationId, conversation.id, lastClientMessage?.content ?? ""),
        loadNoticesSection(organizationId, now),
      ]);
      const history = await getRecentHistoryForAi(conversation.id);
      // La relance parle des articles évoqués dans la conversation, pas des 30 derniers modifiés.
      const catalog = selectCatalogForPrompt(products, { queries: history.slice(-6).map((turn) => ({ text: turn.content, weight: turn.role === "user" ? 2 : 1 })) });
      const systemPrompt = [
        buildSystemPrompt({
          ...settings,
          knownLeadData: (conversation.leadData && typeof conversation.leadData === "object" && !Array.isArray(conversation.leadData) ? conversation.leadData : {}) as Record<string, unknown>,
          products: catalog.detailed,
          catalogIndexSection: buildCatalogIndexSection(catalog.others),
          hoursSection: buildBusinessHoursPrompt(hours, now),
          correctionsSection: memory.corrections,
          noticesSection,
        }),
        buildFollowUpInstruction({ hoursSinceLastMessage: (now.getTime() - lastMessage.createdAt.getTime()) / 3600_000, followUpNumber }),
      ].join("\n\n");
      const reply = await getAiOrchestrator().getReply(conversation.id, systemPrompt, history, { logRun: false });

      if (reply.intent === "erreur_traitement") {
        failures.set(conversation.id, now.getTime());
        result.skipped += 1;
        continue;
      }
      const text = reply.reply.trim();
      if (text.toUpperCase() === FOLLOW_UP_SKIP) {
        // L'IA juge qu'une relance serait déplacée : on n'insiste pas.
        await prisma.$executeRaw`UPDATE conversations SET follow_up_count = ${settings.followUpMax}, last_follow_up_at = ${now} WHERE id = ${conversation.id}`;
        result.skipped += 1;
        continue;
      }

      const sent = await withConversationSendLock(conversation.id, async () => {
        // Entre-temps, le client a peut-être répondu ou une personne a repris la main.
        const fresh = await prisma.conversation.findUnique({
          where: { id: conversation.id },
          select: { status: true, aiEnabled: true, followUpCount: true, stage: true, contact: { select: { optedOut: true } } },
        });
        const newest = await prisma.message.findFirst({ where: { conversationId: conversation.id }, orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true } });
        const lastMessageNow = await prisma.message.findFirst({ where: { conversationId: conversation.id }, orderBy: { createdAt: "desc" }, select: { direction: true, author: true, createdAt: true, aiMeta: true } });
        if (
          !fresh || !newest || !lastMessageNow ||
          !isDueForFollowUp(
            { stage: fresh.stage, status: fresh.status, aiEnabled: fresh.aiEnabled, followUpCount: fresh.followUpCount, optedOut: fresh.contact.optedOut, lastMessage: lastMessageNow },
            { delayHours: settings.followUpDelayHours, max: settings.followUpMax },
            now,
          ) ||
          lastMessageNow.createdAt.getTime() !== lastMessage.createdAt.getTime()
        ) {
          return false;
        }
        await deps.send(organizationId, conversation.contact.whatsappJid, text);
        await recordOutboundMessage({ conversationId: conversation.id, text, author: "AI", aiMeta: { kind: "follow_up", number: followUpNumber } });
        await prisma.$executeRaw`UPDATE conversations SET follow_up_count = follow_up_count + 1, last_follow_up_at = ${now} WHERE id = ${conversation.id}`;
        return true;
      });
      if (sent) {
        delivered = true;
        result.sent += 1;
        sentPerOrganization.set(organizationId, (sentPerOrganization.get(organizationId) ?? 0) + 1);
        console.log(`🔔 [org:${organizationId}] Relance ${followUpNumber} envoyée.`);
        await sleep(PAUSE_BETWEEN_FOLLOW_UPS_MS);
      } else {
        result.skipped += 1;
      }
    } catch (error) {
      failures.set(conversation.id, now.getTime());
      console.error(`❌ [org:${organizationId}] Relance ignorée pour la conversation ${conversation.id} :`, error);
      result.skipped += 1;
    } finally {
      if (reservation && !delivered) {
        await releaseAiResponse(organizationId, reservation).catch((error) => console.error(`❌ [org:${organizationId}] Message du forfait non rendu :`, error));
      }
    }
  }
  return result;
}

/** Réservé aux tests. */
export function resetFollowUpFailuresForTests() {
  failures.clear();
}
