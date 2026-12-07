import { getAiOrchestrator } from "../ai/ai.factory.js";
import type { IncomingWhatsAppMessage, WhatsAppProvider } from "../whatsapp/whatsapp.types.js";
import { answerOwnerMessage } from "./commands.js";
import { isManagerNumber, isSelfChatEnabled } from "./owner-control.service.js";

/**
 * Messages du propriétaire à son agent : ils ne passent jamais par le circuit des clients (pas de conversation dans la
 * boîte de réception, pas de message décompté du forfait, pas de relance).
 */

/** Au-delà, c'est de l'historique rejoué à la reconnexion : on ne réexécute pas un ancien ordre. */
const MAX_AGE_MS = 10 * 60_000;
const handled = new Set<string>();

/**
 * Limites : 60 demandes par heure pour l'entreprise, et 10 en 3 minutes pour une même discussion (un humain n'écrit pas
 * aussi vite : c'est sans doute un autre robot qui répond à l'agent). Une limite atteinte est signalée UNE fois, puis
 * l'agent se tait jusqu'à la fin de la période : deux robots ne peuvent pas se répondre sans fin.
 */
const HOUR_MS = 3_600_000;
const MAX_PER_HOUR = 60;
const MAX_PER_BURST = 10;
const BURST_MS = 3 * 60_000;
export const THROTTLED_TEXT = "⏳ Beaucoup de demandes d'un coup. Je fais une pause : réessayez dans quelques minutes, ou utilisez le tableau de bord.";
const hits = new Map<string, number[]>();
const warnedAt = new Map<string, number>();

function countHit(key: string, now: number, windowMs: number) {
  const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
  recent.push(now);
  hits.set(key, recent.slice(-200));
  if (hits.size > 2000) hits.delete(hits.keys().next().value!);
  return recent.length;
}

/** « ok » : on répond ; « warn » : on prévient (une seule fois) ; « silent » : on ne répond plus. */
export function throttleOwnerMessage(organizationId: string, chat: string, now: number): "ok" | "warn" | "silent" {
  const hourKey = `h:${organizationId}`;
  const burstKey = `b:${organizationId}|${chat}`;
  const perHour = countHit(hourKey, now, HOUR_MS);
  const perBurst = countHit(burstKey, now, BURST_MS);
  const limit = perHour > MAX_PER_HOUR ? { key: hourKey, windowMs: HOUR_MS } : perBurst > MAX_PER_BURST ? { key: burstKey, windowMs: BURST_MS } : null;
  if (!limit) return "ok";
  const last = warnedAt.get(limit.key);
  if (last !== undefined && now - last < limit.windowMs) return "silent";
  warnedAt.set(limit.key, now);
  if (warnedAt.size > 2000) warnedAt.delete(warnedAt.keys().next().value!);
  return "warn";
}

function alreadyHandled(organizationId: string, externalId: string) {
  const key = `${organizationId}:${externalId}`;
  if (handled.has(key)) return true;
  handled.add(key);
  if (handled.size > 2000) handled.delete(handled.values().next().value!);
  return false;
}

async function textOf(organizationId: string, message: IncomingWhatsAppMessage): Promise<string | null> {
  if (message.audio) {
    try {
      return `[Transcription audio] ${await getAiOrchestrator().transcribeAudio(message.audio)}`;
    } catch (error) {
      console.error(`❌ [org:${organizationId}] Vocal du propriétaire non transcrit :`, (error as Error)?.message ?? error);
      return null;
    }
  }
  if (message.media) return message.media.caption?.trim() || null;
  return message.text;
}

async function reply(organizationId: string, message: IncomingWhatsAppMessage, replyJid: string, instance: WhatsAppProvider, now: Date, senderJid = replyJid) {
  if (alreadyHandled(organizationId, message.externalId)) return;
  if (now.getTime() - message.timestamp.getTime() > MAX_AGE_MS) return;
  // Avant toute transcription ou appel à l'IA.
  const gate = throttleOwnerMessage(organizationId, replyJid, now.getTime());
  if (gate === "silent") {
    console.warn(`⏳ [org:${organizationId}] Trop de demandes du propriétaire : message ignoré.`);
    return;
  }
  if (gate === "warn") {
    await instance.sendMessage(replyJid, THROTTLED_TEXT);
    return;
  }
  const text = await textOf(organizationId, message);
  const answer = text === null
    ? message.audio
      ? "🎙️ Je n'ai pas réussi à écouter votre vocal. Réessayez ou écrivez votre demande."
      : "📷 Pour l'instant, je comprends les messages écrits et les vocaux. Écrivez « aide » pour voir ce que vous pouvez me demander."
    : await answerOwnerMessage(organizationId, replyJid, text, now, senderJid);
  console.log(`🧑‍💼 [org:${organizationId}] Demande du propriétaire traitée.`);
  await instance.sendMessage(replyJid, answer);
}

/** Message reçu d'un numéro de gestion. Renvoie true s'il a été pris en charge ici (le circuit client s'arrête). */
export async function handleManagerInbound(
  context: { organizationId: string; instance: WhatsAppProvider; now?: Date },
  message: IncomingWhatsAppMessage,
): Promise<boolean> {
  // WhatsApp masque parfois le numéro derrière un identifiant « @lid » : on retrouve le numéro quand c'est possible.
  const senderJid = message.fromJid.endsWith("@lid")
    ? (await context.instance.phoneJidForLid?.(message.fromJid).catch(() => null)) ?? message.fromJid
    : message.fromJid;
  if (!(await isManagerNumber(context.organizationId, senderJid))) return false;
  try {
    await reply(context.organizationId, message, message.fromJid, context.instance, context.now ?? new Date(), senderJid);
  } catch (error) {
    console.error(`❌ [org:${context.organizationId}] Réponse au propriétaire impossible :`, error);
  }
  return true;
}

/** Message écrit dans la discussion « Moi » du téléphone de l'entreprise (seulement si le propriétaire l'a activée). */
export async function handleSelfChatMessage(
  context: { organizationId: string; instance: WhatsAppProvider; now?: Date },
  message: IncomingWhatsAppMessage,
): Promise<void> {
  try {
    if (!(await isSelfChatEnabled(context.organizationId))) return;
    await reply(context.organizationId, message, message.fromJid, context.instance, context.now ?? new Date());
  } catch (error) {
    console.error(`❌ [org:${context.organizationId}] Réponse dans la discussion « Moi » impossible :`, error);
  }
}

export function resetOwnerInboxForTests() {
  handled.clear();
  hits.clear();
  warnedAt.clear();
}
