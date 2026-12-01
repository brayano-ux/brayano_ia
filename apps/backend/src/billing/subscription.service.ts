import { env } from "../config/env.js";
import { prisma } from "../database/client.js";
import { notifyOrganizationAdmins, notifyPlatformAdmins, buildQuotaReachedEmail, buildTrialLowCreditsEmail, buildSubscriptionExpiringEmail, buildCustomQuotaReachedEmail, buildCustomQuotaReachedPlatformEmail } from "../notifications/owner-notifications.js";
import { notifyOrganizationPush } from "../notifications/push.service.js";
import { PlanLimitError } from "../shared/errors.js";
import { BILLING_PLANS, TRIAL, cheapestPlanWith, getBillingPlan, type BillingPlan, type PlanFeatures } from "./billing-plans.js";

const BILLING_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const QUOTA_NOTICE_EVERY_MS = 24 * 60 * 60 * 1000;
/** Déclenche l'email « plus beaucoup de réponses offertes » quand il n'en reste plus que ça (sur les 100 de l'essai). */
const TRIAL_LOW_CREDITS_THRESHOLD = 20;
/** Déclenche l'email « abonnement bientôt terminé » ce nombre de jours avant l'échéance. */
const SUBSCRIPTION_EXPIRING_WINDOW_DAYS = 3;
/** Aucune fonction réservée, aucun employé : ce qu'obtient une entreprise sans forfait valable quand les forfaits sont appliqués. */
const NO_FEATURES: PlanFeatures = { broadcasts: false, followUps: false, teamMembers: 0 };
/** Quand les forfaits ne sont pas appliqués : tout est ouvert (limité seulement par MAX_TEAM_MEMBERS dans team.service). */
const ALL_FEATURES: PlanFeatures = { broadcasts: true, followUps: true, teamMembers: Number.MAX_SAFE_INTEGER };

/** Formule sur mesure : pas d'échéance. Une date très lointaine garde les requêtes existantes (« expiresAt > maintenant ») valables. */
export const CUSTOM_PLAN_EXPIRES_AT = new Date("9999-12-31T00:00:00.000Z");
export const CUSTOM_PLAN_KEY = "custom";
export const CUSTOM_PLAN_NAME = "Sur mesure";

/**
 * Les forfaits ne coupent personne tant que BILLING_ENFORCED n'est pas « true » : l'assistant répond comme avant, mais les
 * messages sont déjà comptés pour que les chiffres soient prêts le jour où on les applique.
 */
const state = { enforced: env.BILLING_ENFORCED };
export function isBillingEnforced() {
  return state.enforced;
}
/** Réservé aux tests : force l'application des forfaits (null : revient à la variable d'environnement). */
export function setBillingEnforcedForTests(value: boolean | null) {
  state.enforced = value ?? env.BILLING_ENFORCED;
}

export type DenyReason = "trial_exhausted" | "subscription_expired" | "message_quota_exhausted";

export type AiResponseEntitlement =
  | { allowed: true; source: "trial"; remaining: number }
  | { allowed: true; source: "subscription"; remaining: number; periodStartedAt: Date }
  | { allowed: true; source: "unlimited"; remaining: number }
  | { allowed: false; reason: DenyReason };

function denyOrAllow(reason: DenyReason, custom = false): AiResponseEntitlement {
  // Une formule sur mesure est un accord direct avec le client : sa limite s'applique toujours, même quand les forfaits
  // de l'application ne sont pas encore appliqués (BILLING_ENFORCED).
  return state.enforced || custom ? { allowed: false, reason } : { allowed: true, source: "unlimited", remaining: Number.POSITIVE_INFINITY };
}

/** Réserve un message de l'assistant (à appeler avant de répondre ; `releaseAiResponse` le rend si la réponse n'est pas partie). */
export async function reserveAiResponse(organizationId: string): Promise<AiResponseEntitlement> {
  const subscription = await prisma.billingSubscription.findUnique({ where: { organizationId } });
  const now = new Date();

  if (subscription) {
    if (subscription.status !== "ACTIVE" || subscription.expiresAt <= now) return denyOrAllow("subscription_expired", subscription.custom);

    let current = subscription;
    if (now.getTime() - current.periodStartedAt.getTime() >= BILLING_PERIOD_MS) {
      const elapsedPeriods = Math.floor((now.getTime() - current.periodStartedAt.getTime()) / BILLING_PERIOD_MS);
      const nextPeriodStart = new Date(current.periodStartedAt.getTime() + elapsedPeriods * BILLING_PERIOD_MS);
      await prisma.billingSubscription.updateMany({
        where: { id: current.id, periodStartedAt: current.periodStartedAt },
        data: { periodStartedAt: nextPeriodStart, messagesUsed: 0 },
      });
      current = (await prisma.billingSubscription.findUnique({ where: { organizationId } })) ?? current;
    }

    // Un seul UPDATE conditionnel : jamais de dépassement, même avec 50 messages qui arrivent en même temps.
    // Si la formule a été modifiée entre la lecture et l'écriture (passage en sur mesure, limite changée), on relit une fois.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const consumed = await prisma.billingSubscription.updateMany({
        where: { id: current.id, status: "ACTIVE", expiresAt: { gt: now }, periodStartedAt: current.periodStartedAt, messagesUsed: { lt: current.messageLimit } },
        data: { messagesUsed: { increment: 1 } },
      });
      if (consumed.count > 0) break;
      const fresh = await prisma.billingSubscription.findUnique({ where: { organizationId } });
      const changed = fresh && (fresh.periodStartedAt.getTime() !== current.periodStartedAt.getTime() || fresh.messageLimit !== current.messageLimit || fresh.status !== current.status);
      if (!fresh || attempt === 1 || !changed) {
        const latest = fresh ?? current;
        return denyOrAllow(latest.messagesUsed >= latest.messageLimit ? "message_quota_exhausted" : "subscription_expired", latest.custom);
      }
      current = fresh;
      if (current.status !== "ACTIVE" || current.expiresAt <= now) return denyOrAllow("subscription_expired", current.custom);
    }
    return { allowed: true, source: "subscription", remaining: Math.max(0, current.messageLimit - current.messagesUsed - 1), periodStartedAt: current.periodStartedAt };
  }

  const consumed = await prisma.organization.updateMany({
    where: { id: organizationId, freeAiResponsesRemaining: { gt: 0 } },
    data: { freeAiResponsesRemaining: { decrement: 1 } },
  });
  if (consumed.count === 0) return denyOrAllow("trial_exhausted");
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { freeAiResponsesRemaining: true } });
  return { allowed: true, source: "trial", remaining: organization?.freeAiResponsesRemaining ?? 0 };
}

/** Rend le message réservé quand la réponse n'est finalement pas partie (erreur de l'IA, un humain a repris la main…). */
export async function releaseAiResponse(organizationId: string, reservation: Extract<AiResponseEntitlement, { allowed: true }>) {
  if (reservation.source === "unlimited") return;
  if (reservation.source === "trial") {
    await prisma.organization.updateMany({
      where: { id: organizationId, freeAiResponsesRemaining: { lt: TRIAL.messages } },
      data: { freeAiResponsesRemaining: { increment: 1 } },
    });
    return;
  }
  await prisma.billingSubscription.updateMany({
    where: { organizationId, periodStartedAt: reservation.periodStartedAt, messagesUsed: { gt: 0 } },
    data: { messagesUsed: { decrement: 1 } },
  });
}

/**
 * Prévient le propriétaire (email) que l'assistant ne peut plus répondre faute de messages, au plus une fois par 24 h.
 * Ne lève jamais.
 */
export async function notifyQuotaReached(organizationId: string, reason: DenyReason, now = new Date()) {
  try {
    const custom = await prisma.billingSubscription.findFirst({ where: { organizationId, custom: true }, select: { messageLimit: true, messagesUsed: true, periodStartedAt: true } });
    // Formule sur mesure : un avis par période, et seulement si la limite est vraiment atteinte.
    if (custom && custom.messagesUsed < custom.messageLimit) return false;
    const claimed = await prisma.organization.updateMany({
      where: custom
        ? { id: organizationId, OR: [{ quotaNoticeAt: null }, { quotaNoticeAt: { lt: custom.periodStartedAt } }] }
        : { id: organizationId, OR: [{ quotaNoticeAt: null }, { quotaNoticeAt: { lt: new Date(now.getTime() - QUOTA_NOTICE_EVERY_MS) } }] },
      data: { quotaNoticeAt: now },
    });
    if (claimed.count === 0) return false;
    if (custom) {
      void notifyOrganizationAdmins(organizationId, (organizationName) => buildCustomQuotaReachedEmail({ organizationName }));
      void notifyPlatformAdmins(organizationId, (organizationName) => buildCustomQuotaReachedPlatformEmail({ organizationName, messageLimit: custom.messageLimit }));
      void notifyOrganizationPush(organizationId, {
        category: "billing",
        title: "⛔ Limite de messages atteinte",
        body: "Votre assistant ne répond plus à vos clients jusqu'à la prochaine période. Contactez Brayano IA pour relever votre limite.",
        url: "#/forfait",
        tag: "billing",
      });
      return true;
    }
    void notifyOrganizationAdmins(organizationId, (organizationName) => buildQuotaReachedEmail({ organizationName, reason }));
    void notifyOrganizationPush(organizationId, {
      category: "billing",
      title: reason === "trial_exhausted" ? "⛔ Vos réponses offertes sont terminées" : "⛔ Votre forfait est épuisé ou terminé",
      body: "Votre assistant ne répond plus à vos clients. Choisissez un forfait dans « Mon forfait » pour le réactiver.",
      url: "#/forfait",
      tag: "billing",
    });
    return true;
  } catch (error) {
    console.error(`[org:${organizationId}] Avis de quota ignoré :`, error);
    return false;
  }
}

/**
 * Prévient le propriétaire (email) qu'il ne reste plus beaucoup de réponses offertes dans l'essai gratuit, une seule fois.
 * N'a d'effet que pour une entreprise encore en essai (sans abonnement) ; ne lève jamais.
 */
export async function notifyTrialLowCredits(organizationId: string, remaining: number) {
  if (remaining <= 0 || remaining > TRIAL_LOW_CREDITS_THRESHOLD) return false;
  try {
    const claimed = await prisma.organization.updateMany({
      where: { id: organizationId, trialUpgradeEmailSentAt: null },
      data: { trialUpgradeEmailSentAt: new Date() },
    });
    if (claimed.count === 0) return false;
    void notifyOrganizationAdmins(organizationId, (organizationName) => buildTrialLowCreditsEmail({ organizationName, remaining }));
    void notifyOrganizationPush(organizationId, {
      category: "billing",
      title: `⏳ Plus que ${remaining} réponses offertes`,
      body: "Choisissez un forfait dans « Mon forfait » pour que votre assistant continue de répondre sans interruption.",
      url: "#/forfait",
      tag: "billing",
    });
    return true;
  } catch (error) {
    console.error(`[org:${organizationId}] Avis d'essai bientôt épuisé ignoré :`, error);
    return false;
  }
}

/**
 * Parcourt les abonnements actifs qui arrivent à échéance dans les prochains jours et prévient leurs propriétaires
 * (une fois par échéance). Conçue pour être appelée régulièrement par une tâche de fond. Ne lève jamais.
 */
export async function checkExpiringSubscriptions(now = new Date()): Promise<number> {
  let notified = 0;
  try {
    const windowEnd = new Date(now.getTime() + SUBSCRIPTION_EXPIRING_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const expiringSoon = await prisma.billingSubscription.findMany({
      where: { status: "ACTIVE", custom: false, expiresAt: { gt: now, lte: windowEnd }, expiringNoticeSentAt: null },
      select: { id: true, organizationId: true, plan: true, expiresAt: true },
    });
    for (const subscription of expiringSoon) {
      try {
        const claimed = await prisma.billingSubscription.updateMany({
          where: { id: subscription.id, expiringNoticeSentAt: null },
          data: { expiringNoticeSentAt: now },
        });
        if (claimed.count === 0) continue;
        const planName = planOrNull(subscription.plan)?.name ?? subscription.plan;
        void notifyOrganizationAdmins(subscription.organizationId, (organizationName) =>
          buildSubscriptionExpiringEmail({ organizationName, planName, expiresAt: subscription.expiresAt }));
        void notifyOrganizationPush(subscription.organizationId, {
          category: "billing",
          title: `⏳ Votre forfait ${planName} se termine bientôt`,
          body: `Il se termine le ${subscription.expiresAt.toLocaleDateString("fr-FR", { day: "numeric", month: "long", timeZone: "Africa/Douala" })}. Renouvelez-le dans « Mon forfait » pour ne pas couper votre assistant.`,
          url: "#/forfait",
          tag: "billing",
        });
        notified += 1;
      } catch (error) {
        console.error(`[org:${subscription.organizationId}] Avis d'abonnement bientôt terminé ignoré :`, error);
      }
    }
  } catch (error) {
    console.error("Vérification des abonnements bientôt terminés impossible :", error);
  }
  return notified;
}

export interface OrganizationBillingStatus {
  plan: string;
  planName: string;
  status: "ACTIVE" | "EXPIRED";
  isTrial: boolean;
  /** Formule sur mesure : payée en direct à Brayano Service, réglée par l'administrateur de la plateforme. */
  isCustom: boolean;
  /** Les forfaits sont-ils appliqués sur ce serveur ? Sinon rien n'est coupé. */
  enforced: boolean;
  /** L'assistant ne répond plus (uniquement quand les forfaits sont appliqués). */
  blocked: boolean;
  messageLimit: number;
  messagesUsed: number;
  remainingMessages: number;
  periodStartedAt: Date | null;
  expiresAt: Date | null;
  amount: number | null;
  features: PlanFeatures;
  activeWhatsAppChannels: number;
  assistants: number;
  responsibleLimit: number | null;
}

function planOrNull(key: string): BillingPlan | null {
  try {
    return getBillingPlan(key);
  } catch {
    return null;
  }
}

export async function getOrganizationBillingStatus(organizationId: string): Promise<OrganizationBillingStatus> {
  const [subscription, organization] = await Promise.all([
    prisma.billingSubscription.findUnique({ where: { organizationId } }),
    prisma.organization.findUnique({ where: { id: organizationId }, select: { freeAiResponsesRemaining: true, platformSuspended: true } }),
  ]);
  const now = new Date();
  const enforced = state.enforced;

  if (subscription?.custom) {
    // Suspendre l'entreprise est la façon d'arrêter une formule sur mesure : elle apparaît alors « en pause ».
    const active = subscription.status === "ACTIVE" && !organization?.platformSuspended;
    const periodOver = now.getTime() - subscription.periodStartedAt.getTime() >= BILLING_PERIOD_MS;
    const used = periodOver ? 0 : subscription.messagesUsed;
    const remaining = Math.max(0, subscription.messageLimit - used);
    return {
      plan: CUSTOM_PLAN_KEY,
      planName: CUSTOM_PLAN_NAME,
      status: active ? "ACTIVE" : "EXPIRED",
      isTrial: false,
      isCustom: true,
      enforced: true,
      blocked: !active || remaining <= 0,
      messageLimit: subscription.messageLimit,
      messagesUsed: used,
      remainingMessages: remaining,
      periodStartedAt: subscription.periodStartedAt,
      expiresAt: null,
      amount: null,
      features: active
        ? { broadcasts: subscription.customBroadcasts, followUps: subscription.customFollowUps, teamMembers: subscription.customTeamMembers }
        : NO_FEATURES,
      activeWhatsAppChannels: 1,
      assistants: 1,
      responsibleLimit: null,
    };
  }

  if (subscription) {
    const plan = planOrNull(subscription.plan);
    const active = subscription.status === "ACTIVE" && subscription.expiresAt > now;
    const periodOver = now.getTime() - subscription.periodStartedAt.getTime() >= BILLING_PERIOD_MS;
    const used = periodOver ? 0 : subscription.messagesUsed;
    const remaining = Math.max(0, subscription.messageLimit - used);
    return {
      plan: plan?.key ?? subscription.plan,
      planName: plan?.name ?? subscription.plan,
      status: active ? "ACTIVE" : "EXPIRED",
      isTrial: false,
      isCustom: false,
      enforced,
      blocked: enforced && (!active || remaining <= 0),
      messageLimit: subscription.messageLimit,
      messagesUsed: used,
      remainingMessages: remaining,
      periodStartedAt: subscription.periodStartedAt,
      expiresAt: subscription.expiresAt,
      amount: plan?.amount ?? null,
      features: active ? (plan?.features ?? NO_FEATURES) : NO_FEATURES,
      activeWhatsAppChannels: plan?.activeWhatsAppChannels ?? 1,
      assistants: plan?.assistants ?? 1,
      responsibleLimit: null,
    };
  }

  const remaining = organization?.freeAiResponsesRemaining ?? 0;
  return {
    plan: "trial",
    planName: "Essai gratuit",
    status: remaining > 0 ? "ACTIVE" : "EXPIRED",
    isTrial: true,
    isCustom: false,
    enforced,
    blocked: enforced && remaining <= 0,
    messageLimit: TRIAL.messages,
    messagesUsed: Math.max(0, TRIAL.messages - remaining),
    remainingMessages: remaining,
    periodStartedAt: null,
    expiresAt: null,
    amount: null,
    features: remaining > 0 ? TRIAL.features : NO_FEATURES,
    activeWhatsAppChannels: 1,
    assistants: 1,
    responsibleLimit: null,
  };
}

/** Fonctions ouvertes pour l'entreprise : tout, tant que les forfaits ne sont pas appliqués. */
export async function getOrganizationFeatures(organizationId: string): Promise<PlanFeatures> {
  if (!state.enforced) {
    // Forfaits pas encore appliqués : tout est ouvert, sauf pour une formule sur mesure, qui suit toujours les choix de l'administrateur.
    if (!(await isCustomPlan(organizationId))) return ALL_FEATURES;
  }
  return (await getOrganizationBillingStatus(organizationId)).features;
}

/** Refuse (402) une fonction réservée à un forfait supérieur. */
export async function assertFeature(organizationId: string, feature: "broadcasts" | "followUps") {
  const features = await getOrganizationFeatures(organizationId);
  if (features[feature]) return;
  if (await isCustomPlan(organizationId)) {
    throw new PlanLimitError(`${feature === "broadcasts" ? "Les messages en masse ne sont pas inclus" : "Les relances automatiques ne sont pas incluses"} dans votre formule sur mesure. Pour les ajouter, contactez Brayano Service.`);
  }
  const required = cheapestPlanWith(feature);
  const text = feature === "broadcasts"
    ? "Les messages en masse ne sont pas inclus dans votre forfait actuel. Ils sont"
    : "Les relances automatiques ne sont pas incluses dans votre forfait actuel. Elles sont";
  throw new PlanLimitError(`${text} disponibles à partir du forfait ${required.name} (page « Mon forfait »).`);
}

/** Refuse (402) l'ajout d'un employé au-delà de ce que le forfait permet. */
export async function assertCanAddTeamMember(organizationId: string, currentEmployees: number) {
  const { teamMembers } = await getOrganizationFeatures(organizationId);
  if (currentEmployees < teamMembers) return;
  if (await isCustomPlan(organizationId)) {
    throw new PlanLimitError(
      teamMembers === 0
        ? "Les employés ne sont pas inclus dans votre formule sur mesure. Pour en ajouter, contactez Brayano Service."
        : `Votre formule sur mesure permet ${teamMembers} employé${teamMembers > 1 ? "s" : ""}. Pour en ajouter, contactez Brayano Service.`,
    );
  }
  const next = Object.values(BILLING_PLANS).sort((a, b) => a.amount - b.amount).find((plan) => plan.features.teamMembers > currentEmployees);
  throw new PlanLimitError(
    teamMembers === 0
      ? `Les employés ne sont pas inclus dans votre forfait actuel.${next ? ` Ils sont disponibles à partir du forfait ${next.name} (page « Mon forfait »).` : ""}`
      : `Votre forfait permet ${teamMembers} employé${teamMembers > 1 ? "s" : ""}.${next ? ` Passez au forfait ${next.name} pour en ajouter.` : ""}`,
  );
}

/** L'entreprise a-t-elle une formule sur mesure (payée en direct, hors de l'application) ? */
export async function isCustomPlan(organizationId: string): Promise<boolean> {
  return (await prisma.billingSubscription.count({ where: { organizationId, custom: true } })) > 0;
}

export interface CustomPlanSettings {
  /** Messages de l'assistant par période de 30 jours. */
  messageLimit: number;
  broadcasts: boolean;
  followUps: boolean;
  teamMembers: number;
}

/**
 * Passe une entreprise en formule sur mesure, ou modifie sa formule. Le compteur de messages de la période en cours est
 * conservé (changer la limite ne remet pas le compteur à zéro), sauf au passage depuis un forfait ou l'essai.
 */
/** Données d'une formule sur mesure (utilisées aussi à la création d'un client, dans sa transaction). */
export function customPlanData(settings: CustomPlanSettings) {
  return {
    plan: CUSTOM_PLAN_KEY,
    custom: true,
    messageLimit: settings.messageLimit,
    customBroadcasts: settings.broadcasts,
    customFollowUps: settings.followUps,
    customTeamMembers: settings.teamMembers,
    status: "ACTIVE" as const,
    expiresAt: CUSTOM_PLAN_EXPIRES_AT,
    expiringNoticeSentAt: null,
  };
}

export async function setCustomPlan(organizationId: string, settings: CustomPlanSettings, now = new Date()) {
  const data = {
    plan: CUSTOM_PLAN_KEY,
    custom: true,
    messageLimit: settings.messageLimit,
    customBroadcasts: settings.broadcasts,
    customFollowUps: settings.followUps,
    customTeamMembers: settings.teamMembers,
    status: "ACTIVE" as const,
    expiresAt: CUSTOM_PLAN_EXPIRES_AT,
    expiringNoticeSentAt: null,
  };
  const existing = await prisma.billingSubscription.findUnique({ where: { organizationId }, select: { custom: true } });
  await prisma.billingSubscription.upsert({
    where: { organizationId },
    create: { organizationId, ...data, messagesUsed: 0, periodStartedAt: now, startedAt: now },
    update: existing?.custom ? data : { ...data, messagesUsed: 0, periodStartedAt: now },
  });
  // Une limite relevée doit réveiller l'assistant tout de suite : l'avis « limite atteinte » pourra repartir plus tard.
  await prisma.organization.update({ where: { id: organizationId }, data: { quotaNoticeAt: null } });
  return getOrganizationBillingStatus(organizationId);
}

/**
 * Rend l'entreprise aux forfaits de l'application : sa formule devient un forfait terminé (ni essai gratuit rendu, ni
 * message offert). L'assistant ne répond plus tant qu'elle n'a pas payé un forfait depuis « Mon forfait ».
 */
export async function removeCustomPlan(organizationId: string, now = new Date()) {
  await prisma.billingSubscription.updateMany({
    where: { organizationId, custom: true },
    data: {
      custom: false, plan: BILLING_PLANS.starter.key, messageLimit: BILLING_PLANS.starter.messages, status: "INACTIVE", expiresAt: now,
      customBroadcasts: false, customFollowUps: false, customTeamMembers: 0, expiringNoticeSentAt: now,
    },
  });
  return getOrganizationBillingStatus(organizationId);
}

/** Un paiement en ligne a abouti pour un client sur mesure (commencé avant son passage) : l'administrateur décide quoi en faire. */
export function notifyCustomPlanPayment(organizationId: string, planName: string) {
  void notifyPlatformAdmins(organizationId, (organizationName) => ({
    subject: `Paiement en ligne reçu pour un client sur mesure : ${organizationName}`,
    text: `Bonjour,\n\n${organizationName} a payé en ligne le forfait ${planName}, alors qu'il a une formule sur mesure. Le paiement est enregistré, mais sa formule sur mesure n'a pas été modifiée.\n\nÀ vous de voir avec lui : remboursement, ou retour aux forfaits depuis le menu « Clients ».\n\nBrayano IA`,
  }));
}
