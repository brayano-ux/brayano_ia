import webpush from "web-push";
import { env } from "../config/env.js";
import { prisma } from "../database/client.js";

/**
 * Notifications sur le téléphone (Web Push) : envoyées aux mêmes moments que les emails au propriétaire,
 * sur chaque appareil où la personne les a autorisées (application installée, Chrome, ordinateur).
 *
 * Sans clés VAPID (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY), la fonction est simplement désactivée : rien n'est
 * envoyé et le tableau de bord n'affiche pas le bouton d'activation.
 */

export const PUSH_CATEGORIES = [
  { key: "conversations", label: "Un client veut parler à une personne", roles: ["ADMIN", "AGENT"] },
  { key: "payments", label: "Preuve de paiement reçue", roles: ["ADMIN", "AGENT"] },
  { key: "orders", label: "Nouvelles commandes et annulations", roles: ["ADMIN", "AGENT"] },
  { key: "appointments", label: "Nouveaux rendez-vous", roles: ["ADMIN", "AGENT"] },
  { key: "assistant", label: "WhatsApp déconnecté ou assistant en panne", roles: ["ADMIN"] },
  { key: "billing", label: "Forfait presque épuisé ou terminé", roles: ["ADMIN"] },
] as const;

export type PushCategory = (typeof PUSH_CATEGORIES)[number]["key"];
export type PushRole = "ADMIN" | "AGENT";
export type PushPreferences = Partial<Record<PushCategory, boolean>>;

export interface PushMessage {
  category: PushCategory;
  title: string;
  body: string;
  /** Page du tableau de bord à ouvrir au toucher, ex. « #/conversations/<id> ». */
  url?: string;
  /** Une nouvelle notification de même étiquette remplace la précédente (ex. une seule par conversation). */
  tag?: string;
}

const PUSH_TTL_SECONDS = 24 * 60 * 60;
const MAX_TITLE = 80;
const MAX_BODY = 240;

export function isPushConfigured() {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

export function pushPublicKey() {
  return isPushConfigured() ? env.VAPID_PUBLIC_KEY ?? null : null;
}

let vapidReady = false;
function ensureVapid() {
  if (vapidReady || !isPushConfigured()) return;
  const subject = env.VAPID_SUBJECT || (env.SUPPORT_EMAIL ? `mailto:${env.SUPPORT_EMAIL}` : "https://brayanoia.onrender.com");
  webpush.setVapidDetails(subject, env.VAPID_PUBLIC_KEY as string, env.VAPID_PRIVATE_KEY as string);
  vapidReady = true;
}

export function categoriesForRole(role: PushRole) {
  return PUSH_CATEGORIES.filter((category) => (category.roles as readonly string[]).includes(role));
}

/** Préférences lues en base : tout est reçu par défaut, seules les catégories coupées sont à false. */
export function readPreferences(value: unknown): PushPreferences {
  const preferences: PushPreferences = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return preferences;
  for (const { key } of PUSH_CATEGORIES) {
    const raw = (value as Record<string, unknown>)[key];
    if (typeof raw === "boolean") preferences[key] = raw;
  }
  return preferences;
}

export function wantsCategory(role: PushRole, preferences: PushPreferences, category: PushCategory) {
  const allowed = categoriesForRole(role).some((entry) => entry.key === category);
  return allowed && preferences[category] !== false;
}

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export function buildPayload(message: PushMessage) {
  return JSON.stringify({
    title: shorten(message.title.trim(), MAX_TITLE),
    body: shorten(message.body.trim().replace(/\s+/g, " "), MAX_BODY),
    url: message.url ?? "",
    tag: message.tag ?? message.category,
    category: message.category,
  });
}

interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushSender = (subscription: StoredSubscription, payload: string, urgency: "high" | "normal") => Promise<void>;

let senderForTests: PushSender | null = null;
/** Réservé aux tests : remplace l'envoi réel des notifications (null pour revenir au comportement normal). */
export function setPushSenderForTests(sender: PushSender | null) {
  senderForTests = sender;
}

const defaultSender: PushSender = async (subscription, payload, urgency) => {
  ensureVapid();
  await webpush.sendNotification(
    { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
    payload,
    { TTL: PUSH_TTL_SECONDS, urgency },
  );
};

/** Le service de notification a oublié cet appareil (application désinstallée, autorisation retirée). */
function isGone(error: unknown) {
  const status = (error as { statusCode?: number } | null)?.statusCode;
  return status === 404 || status === 410;
}

async function deliver(subscriptions: StoredSubscription[], payload: string, urgency: "high" | "normal", send: PushSender) {
  let delivered = 0;
  await Promise.all(subscriptions.map(async (subscription) => {
    try {
      await send(subscription, payload, urgency);
      delivered += 1;
      await prisma.pushSubscription.update({ where: { id: subscription.id }, data: { lastSuccessAt: new Date() } }).catch(() => undefined);
    } catch (error) {
      if (isGone(error)) {
        await prisma.pushSubscription.delete({ where: { id: subscription.id } }).catch(() => undefined);
        return;
      }
      console.error("[push] Notification refusée :", (error as Error)?.message ?? error);
    }
  }));
  return delivered;
}

const URGENT: PushCategory[] = ["conversations", "payments", "orders", "assistant"];

/**
 * Prévient l'équipe de l'entreprise sur ses appareils. Le propriétaire reçoit tout ; un employé reçoit ce qui
 * concerne les clients (conversations, paiements, commandes, rendez-vous). Ne lève jamais.
 */
export async function notifyOrganizationPush(organizationId: string, message: PushMessage, sendOverride?: PushSender): Promise<number> {
  try {
    const send = sendOverride ?? senderForTests ?? defaultSender;
    if (!isPushConfigured() && send === defaultSender) return 0;
    const users = await prisma.user.findMany({
      where: { organizationId, active: true, pushSubscriptions: { some: {} } },
      select: { role: true, pushPreferences: true, pushSubscriptions: { select: { id: true, endpoint: true, p256dh: true, auth: true } } },
    });
    const subscriptions = users
      .filter((user) => wantsCategory(user.role as PushRole, readPreferences(user.pushPreferences), message.category))
      .flatMap((user) => user.pushSubscriptions);
    if (subscriptions.length === 0) return 0;
    return await deliver(subscriptions, buildPayload(message), URGENT.includes(message.category) ? "high" : "normal", send);
  } catch (error) {
    console.error(`[org:${organizationId}] Notification push ignorée :`, error);
    return 0;
  }
}

/**
 * Prévient une seule personne de l'équipe sur ses appareils (conversation qui lui est confiée), selon ses préférences.
 * Ne lève jamais ; renvoie le nombre d'appareils prévenus.
 */
export async function notifyUserPush(userId: string, message: PushMessage, sendOverride?: PushSender): Promise<number> {
  try {
    const send = sendOverride ?? senderForTests ?? defaultSender;
    if (!isPushConfigured() && send === defaultSender) return 0;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, active: true, pushPreferences: true, pushSubscriptions: { select: { id: true, endpoint: true, p256dh: true, auth: true } } },
    });
    if (!user?.active || !user.pushSubscriptions.length) return 0;
    if (!wantsCategory(user.role as PushRole, readPreferences(user.pushPreferences), message.category)) return 0;
    return await deliver(user.pushSubscriptions, buildPayload(message), URGENT.includes(message.category) ? "high" : "normal", send);
  } catch (error) {
    console.error(`[user:${userId}] Notification push ignorée :`, error);
    return 0;
  }
}

/** Notification d'essai, sur les appareils de la personne seulement. */
export async function sendTestPush(userId: string, send: PushSender = defaultSender): Promise<number> {
  const subscriptions = await prisma.pushSubscription.findMany({ where: { userId }, select: { id: true, endpoint: true, p256dh: true, auth: true } });
  if (subscriptions.length === 0) return 0;
  const payload = buildPayload({
    category: "conversations",
    title: "Brayano IA : notifications activées ✅",
    body: "C'est ici que vous serez prévenu quand un client a besoin de vous, d'une nouvelle commande ou d'un paiement à vérifier.",
    url: "#/accueil",
    tag: "test",
  });
  return deliver(subscriptions, payload, "high", send);
}

export async function saveSubscription(input: { userId: string; organizationId: string; endpoint: string; p256dh: string; auth: string; userAgent: string | null }) {
  // Un même appareil peut changer de compte (déconnexion puis connexion d'un employé) : l'appareil suit la personne connectée.
  await prisma.pushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: { userId: input.userId, organizationId: input.organizationId, endpoint: input.endpoint, p256dh: input.p256dh, auth: input.auth, userAgent: input.userAgent },
    update: { userId: input.userId, organizationId: input.organizationId, p256dh: input.p256dh, auth: input.auth, userAgent: input.userAgent },
  });
}

export async function removeSubscription(userId: string, endpoint: string) {
  await prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
}

export async function getPushState(userId: string, role: PushRole) {
  const [user, devices] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { pushPreferences: true } }),
    prisma.pushSubscription.count({ where: { userId } }),
  ]);
  const preferences = readPreferences(user?.pushPreferences);
  return {
    enabled: isPushConfigured(),
    publicKey: pushPublicKey(),
    devices,
    categories: categoriesForRole(role).map(({ key, label }) => ({ key, label, enabled: preferences[key] !== false })),
  };
}

export async function updatePreferences(userId: string, role: PushRole, changes: PushPreferences) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { pushPreferences: true } });
  const preferences = readPreferences(user?.pushPreferences);
  for (const { key } of categoriesForRole(role)) {
    if (typeof changes[key] === "boolean") preferences[key] = changes[key];
  }
  await prisma.user.update({ where: { id: userId }, data: { pushPreferences: preferences } });
  return getPushState(userId, role);
}

/** « Aïcha Bello » ou, sans nom, « +237 6… » : comment désigner le client dans une notification. */
export function customerLabel(name: string | null | undefined, phone: string | null | undefined) {
  const cleanName = name?.trim();
  if (cleanName) return cleanName;
  const digits = phone?.replace(/\D/g, "");
  return digits ? `+${digits}` : "Un client";
}

export const conversationUrl = (conversationId: string) => `#/conversations/${encodeURIComponent(conversationId)}`;
