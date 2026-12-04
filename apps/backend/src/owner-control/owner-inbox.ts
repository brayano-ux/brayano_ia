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

async function reply(organizationId: string, message: IncomingWhatsAppMessage, replyJid: string, instance: WhatsAppProvider, now: Date) {
  if (alreadyHandled(organizationId, message.externalId)) return;
  if (now.getTime() - message.timestamp.getTime() > MAX_AGE_MS) return;
  const text = await textOf(organizationId, message);
  const answer = text === null
    ? message.audio
      ? "🎙️ Je n'ai pas réussi à écouter votre vocal. Réessayez ou écrivez votre demande."
      : "📷 Pour l'instant, je comprends les messages écrits et les vocaux. Écrivez « aide » pour voir ce que vous pouvez me demander."
    : await answerOwnerMessage(organizationId, replyJid, text, now);
  console.log(`🧑‍💼 [org:${organizationId}] Demande du propriétaire traitée.`);
  await instance.sendMessage(replyJid, answer);
}

/** Message reçu d'un numéro de gestion. Renvoie true s'il a été pris en charge ici (le circuit client s'arrête). */
export async function handleManagerInbound(
  context: { organizationId: string; instance: WhatsAppProvider; now?: Date },
  message: IncomingWhatsAppMessage,
): Promise<boolean> {
  if (!(await isManagerNumber(context.organizationId, message.fromJid))) return false;
  try {
    await reply(context.organizationId, message, message.fromJid, context.instance, context.now ?? new Date());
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
}
