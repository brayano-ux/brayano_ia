import { formatLocalDate } from "../../appointments/availability.js";
import { cheapestPlanWith } from "../../billing/billing-plans.js";
import { getOrganizationFeatures, isCustomPlan } from "../../billing/subscription.service.js";
import { env } from "../../config/env.js";
import { prisma } from "../../database/client.js";
import { PlanLimitError, ValidationError } from "../../shared/errors.js";
import { planSpeech } from "./speech-text.js";
import { encodeVoiceNote } from "./voice-encoding.js";
import { isSpeechSynthesisAvailable, synthesizeSpeech, type VoiceGender } from "./speech-synthesis.js";

/**
 * Réponses de l'agent en note vocale, pour les clients qui lisent peu ou qui écrivent eux-mêmes en vocal.
 * « mirror » : l'agent répond en vocal quand le client vient d'en envoyer un ; « always » : à chaque réponse.
 * Tout échec (voix indisponible, plafond du jour, ffmpeg) retombe sur la réponse écrite, jamais sur un silence.
 */

export const VOICE_REPLY_MODES = ["off", "mirror", "always"] as const;
export type VoiceReplyMode = (typeof VOICE_REPLY_MODES)[number];

export interface VoiceNote {
  audio: Buffer;
  seconds: number;
  /** Le texte écrit doit suivre (montants, numéros, liens : voir speech-text.ts). */
  alsoSendText: boolean;
}

export function isVoiceReplyMode(value: unknown): value is VoiceReplyMode {
  return typeof value === "string" && (VOICE_REPLY_MODES as readonly string[]).includes(value);
}

export function wantsVoiceReply(mode: unknown, clientSentVoice: boolean): boolean {
  return mode === "always" || (mode === "mirror" && clientSentVoice);
}

/** Les notes vocales suivent le même forfait que les relances automatiques (la voix coûte à générer). */
export async function voiceNotesIncluded(organizationId: string): Promise<boolean> {
  return (await getOrganizationFeatures(organizationId)).followUps;
}

/** Refuse (402) d'activer les notes vocales sur un forfait qui ne les inclut pas. */
export async function assertVoiceNotesIncluded(organizationId: string): Promise<void> {
  if (await voiceNotesIncluded(organizationId)) return;
  if (await isCustomPlan(organizationId)) {
    throw new PlanLimitError("Les réponses en note vocale ne sont pas incluses dans votre formule sur mesure. Pour les ajouter, contactez Brayano Service.");
  }
  throw new PlanLimitError(`Les réponses en note vocale sont incluses à partir du forfait ${cheapestPlanWith("followUps").name}.`);
}

/** Réserve une note vocale dans le plafond du jour (atomique : deux réponses simultanées ne dépassent pas le plafond). */
async function reserveVoiceNote(organizationId: string, day: string): Promise<boolean> {
  const limit = env.VOICE_NOTES_DAILY_LIMIT;
  if (limit <= 0) return false;
  await prisma.voiceNoteUsage.upsert({
    where: { organizationId_day: { organizationId, day } },
    create: { organizationId, day, count: 0 },
    update: {},
  });
  const reserved = await prisma.voiceNoteUsage.updateMany({
    where: { organizationId, day, count: { lt: limit } },
    data: { count: { increment: 1 } },
  });
  return reserved.count === 1;
}

async function releaseVoiceNote(organizationId: string, day: string): Promise<void> {
  await prisma.voiceNoteUsage.updateMany({
    where: { organizationId, day, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  }).catch(() => undefined);
}

/**
 * Fabrique la note vocale d'une réponse, ou null s'il faut répondre par écrit (réponse trop longue, voix
 * indisponible, forfait, plafond du jour atteint, erreur de synthèse ou d'encodage).
 */
export async function buildVoiceNote(input: {
  organizationId: string;
  text: string;
  gender: VoiceGender;
  timezone: string;
  now?: Date | undefined;
}): Promise<VoiceNote | null> {
  const plan = planSpeech(input.text);
  if (!plan || !isSpeechSynthesisAvailable()) return null;
  if (!await voiceNotesIncluded(input.organizationId)) return null;
  const day = formatLocalDate(input.now ?? new Date(), input.timezone);
  if (!await reserveVoiceNote(input.organizationId, day)) {
    console.warn(`[org:${input.organizationId}] Plafond quotidien de notes vocales atteint : réponse écrite.`);
    return null;
  }
  try {
    const speech = await synthesizeSpeech(plan.speech, input.gender);
    const encoded = await encodeVoiceNote(speech.pcm, speech.sampleRate);
    return { ...encoded, alsoSendText: plan.alsoSendText };
  } catch (error) {
    await releaseVoiceNote(input.organizationId, day);
    console.error(`❌ [org:${input.organizationId}] Note vocale non générée, réponse écrite :`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** Aperçu pour le tableau de bord (« Écouter la voix ») : ne compte pas dans le plafond, mais exige le forfait. */
export async function previewVoice(organizationId: string, text: string, gender: VoiceGender): Promise<Buffer> {
  await assertVoiceNotesIncluded(organizationId);
  if (!isSpeechSynthesisAvailable()) throw new ValidationError("La voix n'est pas configurée sur le serveur (clé GEMINI_API_KEY manquante).");
  const plan = planSpeech(text);
  if (!plan) throw new ValidationError("Ce texte est trop long pour une note vocale (700 caractères au maximum).");
  const speech = await synthesizeSpeech(plan.speech, gender);
  return (await encodeVoiceNote(speech.pcm, speech.sampleRate)).audio;
}
