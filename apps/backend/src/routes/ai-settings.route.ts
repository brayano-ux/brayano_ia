import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  getOrCreateAiSettings,
  markPersonaSeen,
  updateAiSettings,
} from "../ai/ai-settings.service.js";
import { isValidTimezone } from "../appointments/availability.js";
import { workingHoursSchema } from "../appointments/appointments.service.js";
import { getPlatformSuspension } from "../organizations/platform-suspension.service.js";
import { assertFeature } from "../billing/subscription.service.js";
import { BUSINESS_INFO_MAX_LENGTH } from "../ai/settings-limits.js";
import { AppError, ValidationError } from "../shared/errors.js";
import { evaluateRateLimit } from "../auth/rate-limit.js";
import { assertVoiceNotesIncluded, previewVoice, VOICE_REPLY_MODES, voiceNotesIncluded } from "../ai/voice/voice-reply.js";
import { isSpeechSynthesisAvailable, isVoiceGender, VOICE_GENDERS } from "../ai/voice/speech-synthesis.js";

const updateAiSettingsSchema = z.object({
  agentName: z.string().min(1).optional(),
  businessInfo: z.string().max(BUSINESS_INFO_MAX_LENGTH, "Les informations sur votre activité ne doivent pas dépasser 50 000 caractères.").optional(),
  systemPrompt: z.string().min(1).optional(),
  welcomeMessage: z.string().optional(),
  qualificationFields: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  aiEnabled: z.boolean().optional(),
  responseDelaySeconds: z.union([z.literal(3), z.literal(5), z.literal(7), z.literal(60), z.literal(120)]).optional(),
  businessHoursEnabled: z.boolean().optional(),
  businessHours: workingHoursSchema.optional(),
  businessTimezone: z.string().refine(isValidTimezone, "Fuseau horaire inconnu.").optional(),
  closedMessage: z.string().trim().max(500).nullable().optional(),
  followUpEnabled: z.boolean().optional(),
  followUpDelayHours: z.number().int().min(2).max(72).optional(),
  followUpMax: z.number().int().min(1).max(2).optional(),
  agentDomain: z.string().trim().max(60).optional(),
  agentRole: z.string().trim().max(60).optional(),
  agentTone: z.string().trim().max(60).optional(),
  topicGateEnabled: z.boolean().optional(),
  topicGateTopic: z.string().trim().max(200).nullable().optional(),
  adOnlyEnabled: z.boolean().optional(),
  negotiationEnabled: z.boolean().optional(),
  negotiationMaxDiscountPercent: z.number().int().min(1, "La remise doit être d'au moins 1 %.").max(50, "La remise ne peut pas dépasser 50 %.").nullable().optional(),
  negotiationDiscountMode: z.enum(["percent", "amount"]).optional(),
  negotiationMaxDiscountAmount: z.number().int("Le montant de la remise doit être un nombre entier.").min(100, "Le montant de la remise doit être d'au moins 100 FCFA.").max(10_000_000).nullable().optional(),
  shopLatitude: z.number().min(-90).max(90).nullable().optional(),
  shopLongitude: z.number().min(-180).max(180).nullable().optional(),
  shopLocationLabel: z.string().trim().max(80).nullable().optional(),
  voiceReplyMode: z.enum(VOICE_REPLY_MODES).optional(),
  voiceGender: z.enum(VOICE_GENDERS).optional(),
});

const voicePreviewSchema = z.object({
  text: z.string().trim().min(1, "Écrivez une phrase à faire lire.").max(700, "700 caractères au maximum pour une note vocale."),
  gender: z.enum(VOICE_GENDERS).optional(),
}).strict();

export async function aiSettingsRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/ai-settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const settings = await getOrCreateAiSettings(orgId);
    const suspension = await getPlatformSuspension(orgId);
    return {
      settings,
      platformSuspension: suspension,
      voice: { available: isSpeechSynthesisAvailable(), included: await voiceNotesIncluded(orgId) },
    };
  });

  app.put("/organizations/:orgId/ai-settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = updateAiSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues[0]?.message);
    }

    // Les relances automatiques ne sont pas incluses dans tous les forfaits (voir billing-plans.ts) ;
    // jusqu'ici rien ne l'empêchait de s'activer ici, seul l'envoi était silencieusement sauté côté job.
    if (parsed.data.followUpEnabled === true) {
      await assertFeature(orgId, "followUps");
    }
    if (parsed.data.voiceReplyMode && parsed.data.voiceReplyMode !== "off") {
      await assertVoiceNotesIncluded(orgId);
    }

    const settingsInput: {
      agentName?: string | undefined;
      businessInfo?: string | undefined;
      systemPrompt?: string | undefined;
      welcomeMessage?: string | undefined;
      qualificationFields?: string[] | undefined;
      aiEnabled?: boolean | undefined;
      responseDelaySeconds?: 3 | 5 | 7 | 60 | 120 | undefined;
      businessHoursEnabled?: boolean | undefined;
      businessHours?: z.infer<typeof workingHoursSchema> | undefined;
      businessTimezone?: string | undefined;
      closedMessage?: string | null | undefined;
      followUpEnabled?: boolean | undefined;
      followUpDelayHours?: number | undefined;
      followUpMax?: number | undefined;
      agentDomain?: string | undefined;
      agentRole?: string | undefined;
      agentTone?: string | undefined;
      topicGateEnabled?: boolean | undefined;
      topicGateTopic?: string | null | undefined;
      adOnlyEnabled?: boolean | undefined;
      negotiationEnabled?: boolean | undefined;
      negotiationMaxDiscountPercent?: number | null | undefined;
      negotiationDiscountMode?: "percent" | "amount" | undefined;
      negotiationMaxDiscountAmount?: number | null | undefined;
      shopLatitude?: number | null | undefined;
      shopLongitude?: number | null | undefined;
      shopLocationLabel?: string | null | undefined;
      voiceReplyMode?: "off" | "mirror" | "always" | undefined;
      voiceGender?: "female" | "male" | undefined;
    } = {};

    if (parsed.data.agentName !== undefined) settingsInput.agentName = parsed.data.agentName;
    if (parsed.data.businessInfo !== undefined) settingsInput.businessInfo = parsed.data.businessInfo;
    if (parsed.data.systemPrompt !== undefined) settingsInput.systemPrompt = parsed.data.systemPrompt;
    if (parsed.data.welcomeMessage !== undefined) settingsInput.welcomeMessage = parsed.data.welcomeMessage;
    if (parsed.data.qualificationFields !== undefined) settingsInput.qualificationFields = parsed.data.qualificationFields;
    if (parsed.data.aiEnabled !== undefined) settingsInput.aiEnabled = parsed.data.aiEnabled;
    if (parsed.data.responseDelaySeconds !== undefined) {
      settingsInput.responseDelaySeconds = parsed.data.responseDelaySeconds;
    }

    if (parsed.data.businessHoursEnabled !== undefined) settingsInput.businessHoursEnabled = parsed.data.businessHoursEnabled;
    if (parsed.data.businessHours !== undefined) settingsInput.businessHours = parsed.data.businessHours;
    if (parsed.data.businessTimezone !== undefined) settingsInput.businessTimezone = parsed.data.businessTimezone;
    if (parsed.data.closedMessage !== undefined) settingsInput.closedMessage = parsed.data.closedMessage;
    if (parsed.data.followUpEnabled !== undefined) settingsInput.followUpEnabled = parsed.data.followUpEnabled;
    if (parsed.data.followUpDelayHours !== undefined) settingsInput.followUpDelayHours = parsed.data.followUpDelayHours;
    if (parsed.data.followUpMax !== undefined) settingsInput.followUpMax = parsed.data.followUpMax;
    if (parsed.data.agentDomain !== undefined) settingsInput.agentDomain = parsed.data.agentDomain;
    if (parsed.data.agentRole !== undefined) settingsInput.agentRole = parsed.data.agentRole;
    if (parsed.data.agentTone !== undefined) settingsInput.agentTone = parsed.data.agentTone;
    if (parsed.data.topicGateEnabled !== undefined) settingsInput.topicGateEnabled = parsed.data.topicGateEnabled;
    if (parsed.data.topicGateTopic !== undefined) settingsInput.topicGateTopic = parsed.data.topicGateTopic;
    if (parsed.data.adOnlyEnabled !== undefined) settingsInput.adOnlyEnabled = parsed.data.adOnlyEnabled;
    if (parsed.data.negotiationEnabled !== undefined) settingsInput.negotiationEnabled = parsed.data.negotiationEnabled;
    if (parsed.data.negotiationMaxDiscountPercent !== undefined) {
      settingsInput.negotiationMaxDiscountPercent = parsed.data.negotiationMaxDiscountPercent;
    }
    // Remise en montant fixe : sans montant, l'agent retomberait en silence sur le pourcentage. On le refuse clairement.
    if (parsed.data.negotiationDiscountMode === "amount" && parsed.data.negotiationEnabled !== false && !parsed.data.negotiationMaxDiscountAmount) {
      const current = parsed.data.negotiationMaxDiscountAmount === undefined
        ? await getOrCreateAiSettings(orgId)
        : null;
      if (!current?.negotiationMaxDiscountAmount) throw new ValidationError("Indiquez le montant maximal de la remise (en FCFA).");
    }
    if (parsed.data.negotiationDiscountMode !== undefined) settingsInput.negotiationDiscountMode = parsed.data.negotiationDiscountMode;
    if (parsed.data.negotiationMaxDiscountAmount !== undefined) settingsInput.negotiationMaxDiscountAmount = parsed.data.negotiationMaxDiscountAmount;
    if (parsed.data.shopLatitude !== undefined) settingsInput.shopLatitude = parsed.data.shopLatitude;
    if (parsed.data.shopLongitude !== undefined) settingsInput.shopLongitude = parsed.data.shopLongitude;
    if (parsed.data.shopLocationLabel !== undefined) settingsInput.shopLocationLabel = parsed.data.shopLocationLabel;
    if (parsed.data.voiceReplyMode !== undefined) settingsInput.voiceReplyMode = parsed.data.voiceReplyMode;
    if (parsed.data.voiceGender !== undefined) settingsInput.voiceGender = parsed.data.voiceGender;

    const settings = await updateAiSettings(orgId, settingsInput);
    return { settings };
  });

  // « Écouter la voix » : renvoie une note vocale d'essai (OGG/Opus). Chaque essai coûte : limité par entreprise.
  app.post("/organizations/:orgId/ai-settings/voice-preview", async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = voicePreviewSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message);
    if (!evaluateRateLimit(`voice-preview:${orgId}`, 10, 10 * 60_000)) {
      throw new AppError("Vous avez écouté beaucoup d'essais. Réessayez dans quelques minutes.", 429, "RATE_LIMITED");
    }
    const settings = await getOrCreateAiSettings(orgId);
    const gender = parsed.data.gender ?? (isVoiceGender(settings.voiceGender) ? settings.voiceGender : "female");
    const audio = await previewVoice(orgId, parsed.data.text, gender);
    return reply.header("Content-Type", "audio/ogg").header("Cache-Control", "no-store").send(audio);
  });

  app.post("/organizations/:orgId/ai-settings/persona-seen", async (request) => {
    const { orgId } = request.params as { orgId: string };
    await markPersonaSeen(orgId);
    return { success: true };
  });
}
