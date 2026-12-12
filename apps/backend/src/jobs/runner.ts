import { resumeBroadcasts } from "../broadcasts/broadcasts.service.js";
import { whatsappBroadcastDeps } from "../broadcasts/broadcasts.route.js";
import { env } from "../config/env.js";
import { cleanupOldClientMedia } from "../media/client-media-cleanup.js";
import { cleanupShopCarts } from "../shop/cart.service.js";
import { checkExpiringSubscriptions } from "../billing/subscription.service.js";
import { runFollowUps } from "./follow-ups.js";
import { runDailyReports } from "../owner-control/daily-report.job.js";
import { runMorningDigests } from "../owner-control/morning-digest.job.js";
import { runCreditReminders } from "../credits/credit-reminders.job.js";
import { runWinbacks } from "../loyalty/winback.job.js";
import { runStatusPosts } from "../status/status.service.js";
import { runAppointmentReminders } from "../appointments/appointment-reminders.job.js";
import { runWhatsAppConnectReminders } from "../notifications/whatsapp-connect-reminders.js";

const TICK_MS = 5 * 60_000;
const DAY_MS = 24 * 3600_000;

let timer: NodeJS.Timeout | null = null;
let tickRunning = false;
let lastCleanupAt = 0;
let lastBillingCheckAt = 0;
let lastReminderCheckAt = 0;
const HOUR_MS = 3600_000;

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    // Reprend les messages groupés restés « en cours » (WhatsApp reconnecté, redéploiement).
    await resumeBroadcasts(whatsappBroadcastDeps).catch((error) => console.error("❌ Reprise des messages groupés impossible :", error));

    const followUps = await runFollowUps(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Relances automatiques impossibles :", error);
      return null;
    });
    if (followUps?.sent) console.log(`🔔 ${followUps.sent} relance(s) envoyée(s).`);

    // Rappels de paiement du cahier de crédit (sans IA, peu à la fois, aux heures d'ouverture).
    const credits = await runCreditReminders(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Rappels du cahier de crédit impossibles :", error);
      return null;
    });
    if (credits?.sent) console.log(`💰 ${credits.sent} rappel(s) de crédit envoyé(s).`);

    // Rappel au client la veille de son rendez-vous.
    const appointmentReminders = await runAppointmentReminders(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Rappels de rendez-vous impossibles :", error);
      return 0;
    });
    if (appointmentReminders) console.log(`📅 ${appointmentReminders} rappel(s) de rendez-vous envoyé(s).`);

    // Un message aux clients partis depuis longtemps (si le commerçant l'a activé).
    const winbacks = await runWinbacks(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Relances des clients inactifs impossibles :", error);
      return 0;
    });
    if (winbacks) console.log(`💌 ${winbacks} client(s) inactif(s) relancé(s).`);

    // Statut WhatsApp automatique : nouveautés et codes promo prévus (si le commerçant l'a activé).
    const statuses = await runStatusPosts().catch((error) => {
      console.error("❌ Publication des statuts WhatsApp impossible :", error);
      return 0;
    });
    if (statuses) console.log(`📣 ${statuses} statut(s) WhatsApp publié(s).`);

    // Bilan du soir sur WhatsApp, à l'heure choisie par chaque entreprise.
    const reports = await runDailyReports(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Bilans du soir impossibles :", error);
      return 0;
    });
    if (reports) console.log(`📊 Bilan du soir envoyé pour ${reports} entreprise(s).`);

    const digests = await runMorningDigests(whatsappBroadcastDeps).catch((error) => {
      console.error("❌ Résumés du matin impossibles :", error);
      return 0;
    });
    if (digests) console.log(`☀️ Résumé du matin envoyé pour ${digests} entreprise(s).`);

    if (Date.now() - lastCleanupAt > DAY_MS) {
      lastCleanupAt = Date.now();
      const removed = await cleanupOldClientMedia().catch((error) => {
        console.error("❌ Nettoyage des fichiers reçus impossible :", error);
        return 0;
      });
      if (removed) console.log(`🧹 ${removed} ancien(s) fichier(s) de clients supprimé(s).`);
      const carts = await cleanupShopCarts().catch((error) => {
        console.error("❌ Nettoyage des paniers de la boutique impossible :", error);
        return 0;
      });
      if (carts) console.log(`🧹 ${carts} panier(s) de boutique jamais envoyé(s) supprimé(s).`);
    }

    if (Date.now() - lastBillingCheckAt > DAY_MS) {
      lastBillingCheckAt = Date.now();
      const notified = await checkExpiringSubscriptions().catch((error) => {
        console.error("❌ Vérification des abonnements bientôt terminés impossible :", error);
        return 0;
      });
      if (notified) console.log(`💳 ${notified} propriétaire(s) prévenu(s) d'un abonnement bientôt terminé.`);
    }

    // Une fois par heure : rappel aux comptes créés sans avoir relié leur WhatsApp.
    if (Date.now() - lastReminderCheckAt > HOUR_MS) {
      lastReminderCheckAt = Date.now();
      const reminded = await runWhatsAppConnectReminders().catch((error) => {
        console.error("❌ Rappels « connectez votre WhatsApp » impossibles :", error);
        return 0;
      });
      if (reminded) console.log(`📱 ${reminded} propriétaire(s) invité(s) à relier leur WhatsApp.`);
    }
  } finally {
    tickRunning = false;
  }
}

/** Tâches de fond : relances, reprise des messages groupés, nettoyage. Désactivables avec BACKGROUND_JOBS=false. */
export function startBackgroundJobs() {
  if (!env.BACKGROUND_JOBS || timer) return;
  // Premier passage 1 minute après le démarrage : le temps que les sessions WhatsApp se reconnectent.
  setTimeout(() => void tick(), 60_000).unref();
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  console.log("⏱️  Tâches de fond démarrées (relances, messages groupés, nettoyage).");
}

export function stopBackgroundJobs() {
  if (timer) clearInterval(timer);
  timer = null;
}
