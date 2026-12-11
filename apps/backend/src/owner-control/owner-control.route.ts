import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { evaluateRateLimit } from "../auth/rate-limit.js";
import { prisma } from "../database/client.js";
import { AppError, ValidationError } from "../shared/errors.js";
import { formatWhatsAppNumber } from "../shared/phone.js";
import { getWhatsAppAccountStatus, sendWhatsAppMessageForOrg } from "../whatsapp/whatsapp.registry.js";
import { addNotice, isValidDay, listActiveNotices, removeNotice } from "./notices.js";
import {
  addManagerNumber,
  getOwnerControlSettings,
  listManagerNumbers,
  removeManagerNumber,
  MORNING_HOURS,
  REPORT_HOURS,
  updateOwnerControlSettings,
} from "./owner-control.service.js";
import { buildReportText, collectReport, questionsOf, rememberReportQuestions } from "./report.js";

const settingsSchema = z.object({
  selfChatEnabled: z.boolean().optional(),
  dailyReportEnabled: z.boolean().optional(),
  dailyReportHour: z.number().int().min(REPORT_HOURS.min).max(REPORT_HOURS.max).optional(),
  ownerAlertsEnabled: z.boolean().optional(),
  morningDigestEnabled: z.boolean().optional(),
  morningDigestHour: z.number().int().min(MORNING_HOURS.min).max(MORNING_HOURS.max).optional(),
}).strict();

const managerSchema = z.object({
  whatsappNumber: z.string().trim().min(1, "Le numéro est requis."),
  label: z.string().trim().max(60).optional(),
});

const noticeSchema = z.object({
  text: z.string().trim().min(1, "Écrivez le texte de l'annonce.").max(300),
  endsOn: z.string().trim().refine(isValidDay, "Date de fin invalide.").nullish().or(z.literal("")),
});

async function overview(organizationId: string) {
  const [settings, managers, notices, account] = await Promise.all([
    getOwnerControlSettings(organizationId),
    listManagerNumbers(organizationId),
    listActiveNotices(organizationId),
    prisma.whatsAppAccount.findFirst({ where: { organizationId }, select: { phoneNumber: true } }),
  ]);
  const businessNumber = account?.phoneNumber?.replace(/\D/g, "") || null;
  return {
    settings: {
      selfChatEnabled: settings.selfChatEnabled,
      dailyReportEnabled: settings.dailyReportEnabled,
      dailyReportHour: settings.dailyReportHour,
      ownerAlertsEnabled: settings.ownerAlertsEnabled,
      morningDigestEnabled: settings.morningDigestEnabled,
      morningDigestHour: settings.morningDigestHour,
    },
    managers,
    notices,
    businessNumber: businessNumber ? formatWhatsAppNumber(businessNumber) : null,
    whatsappConnected: getWhatsAppAccountStatus(organizationId) === "CONNECTED",
  };
}

/** Pilotage de l'agent par WhatsApp : numéros de gestion, discussion « Moi », bilan du soir, annonces du moment. */
export async function ownerControlRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/owner-control", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return overview(orgId);
  });

  app.put("/organizations/:orgId/owner-control/settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Réglage invalide.");
    await updateOwnerControlSettings(orgId, parsed.data);
    return overview(orgId);
  });

  app.post("/organizations/:orgId/owner-control/managers", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = managerSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message);
    await addManagerNumber(orgId, parsed.data);
    return overview(orgId);
  });

  app.delete("/organizations/:orgId/owner-control/managers/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await removeManagerNumber(orgId, id);
    return overview(orgId);
  });

  app.post("/organizations/:orgId/owner-control/notices", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = noticeSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message);
    await addNotice(orgId, { text: parsed.data.text, endsOn: parsed.data.endsOn || null });
    return overview(orgId);
  });

  app.delete("/organizations/:orgId/owner-control/notices/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await removeNotice(orgId, id);
    return overview(orgId);
  });

  /** « Recevoir le bilan maintenant » : le bilan du jour, tout de suite, sur les numéros de gestion. */
  app.post("/organizations/:orgId/owner-control/report/send", async (request) => {
    const { orgId } = request.params as { orgId: string };
    if (!evaluateRateLimit(`owner-report:${orgId}`, 5, 60 * 60_000)) throw new AppError("Vous avez déjà demandé plusieurs bilans cette heure-ci. Réessayez plus tard.", 429, "RATE_LIMITED");
    const state = await overview(orgId);
    if (!state.whatsappConnected) throw new ValidationError("Connectez d'abord votre WhatsApp (page « WhatsApp »).");
    const recipients = state.managers.map((manager) => manager.whatsappNumber);
    const own = await prisma.whatsAppAccount.findFirst({ where: { organizationId: orgId }, select: { phoneNumber: true } });
    if (state.settings.selfChatEnabled && own?.phoneNumber) recipients.push(own.phoneNumber.replace(/\D/g, ""));
    if (!recipients.length) throw new ValidationError("Ajoutez d'abord un numéro de gestion, ou activez la discussion « Moi ».");
    const data = await collectReport(orgId, 1);
    const text = buildReportText(data);
    await rememberReportQuestions(orgId, questionsOf(data));
    let delivered = 0;
    for (const number of recipients) {
      try {
        await sendWhatsAppMessageForOrg(orgId, `${number}@s.whatsapp.net`, text);
        delivered += 1;
      } catch (error) {
        console.error(`❌ [org:${orgId}] Bilan non envoyé à un numéro de gestion :`, (error as Error)?.message ?? error);
      }
    }
    return { delivered, recipients: recipients.length };
  });
}
