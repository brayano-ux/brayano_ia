import { api } from "../../services/api.js";
import { $, $$, escapeHtml, showToast } from "../../utils/dom.js";
import { formatDateTime } from "../../utils/format.js";
import { readSession } from "../../services/storage.js";
import { isAgentRole } from "../navigation/roles.js";
import { getState } from "../../state/store.js";
import { populateCountrySelect, readPhoneField, setPhoneFieldFromDigits } from "../../utils/phone-field.js";
import { icon } from "../../ui/icons.js";
import { lockScroll, trapFocus, unlockScroll } from "../../ui/overlay.js";

/**
 * « Mon forfait » : où en est l'entreprise (essai ou forfait, messages utilisés), choix d'un forfait et paiement Mobile Money,
 * et bandeau d'alerte quand les messages de l'assistant s'épuisent. Les forfaits ne coupent rien tant que le serveur ne les applique pas.
 */

const POLL_MS = 4000;
/** Contact de Brayano Service : un client sur mesure modifie sa formule en écrivant, pas en payant en ligne. */
const CONTACT_URL = "https://wa.me/237683260520?text=" + encodeURIComponent("Bonjour, je souhaite modifier ma formule sur mesure Brayano IA.");
const POLL_MAX_MS = 3 * 60_000;
const CACHE_MS = 20_000;

let plansData = null;
let statusCache = { at: 0, value: null };
let paying = null;
let pollTimer = null;

const money = (value) => `${new Intl.NumberFormat("fr-FR").format(value).replace(/[  ]/g, " ")} FCFA`;
const count = (value) => new Intl.NumberFormat("fr-FR").format(value).replace(/[  ]/g, " ");

/** Statut du forfait (gardé 20 s pour ne pas redemander à chaque page). Renvoie null pour un employé ou en cas d'erreur. */
export async function getBillingStatus({ fresh = false } = {}) {
  if (isAgentRole() || !readSession()?.token) return null;
  if (!fresh && statusCache.value && Date.now() - statusCache.at < CACHE_MS) return statusCache.value;
  try {
    statusCache = { at: Date.now(), value: await api("/billing/account") };
  } catch {
    statusCache = { at: 0, value: null };
  }
  return statusCache.value;
}

/* ------------------------------------------------ fonctions de la formule */

/**
 * Client sur mesure : les fonctions que sa formule n'inclut pas disparaissent du tableau de bord (le serveur les refuse
 * de toute façon). Les forfaits payés en ligne gardent l'affichage habituel, qui invite à passer au forfait supérieur.
 */
export function applyPlanFeatures(status) {
  const locked = (feature) => Boolean(status?.isCustom && status.enforced && !status.features?.[feature]);
  document.body.classList.toggle("plan-no-broadcasts", locked("broadcasts"));
  document.body.classList.toggle("plan-no-followups", locked("followUps"));
  syncFollowUpLock();
  // Arrivé directement sur l'adresse des messages groupés avant que la formule soit connue : retour à l'accueil.
  if (locked("broadcasts") && document.body.dataset.currentView === "broadcasts") $('.nav-item[data-view="overview"]')?.click();
}

/** Interrupteur « Relances automatiques » : coupé et verrouillé quand la formule sur mesure ne les inclut pas. */
export function syncFollowUpLock() {
  const toggle = $("#fu-enabled");
  if (!toggle) return;
  const locked = document.body.classList.contains("plan-no-followups");
  toggle.disabled = locked;
  if (locked && toggle.checked) {
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
  }
  $("#fu-locked")?.classList.toggle("hidden", !locked);
}

/* ---------------------------------------------- bandeau et jauge du menu */

/** Jauge du menu latéral : forfait en cours et messages utilisés, toujours sous les yeux. */
function renderSidebarPlan(status) {
  const card = $("#sidebar-plan");
  if (!card) return;
  if (!status) {
    card.classList.add("hidden");
    return;
  }
  const percent = status.messageLimit ? Math.min(100, Math.round((status.messagesUsed / status.messageLimit) * 100)) : 0;
  const low = status.blocked || percent >= 80;
  $("#sidebar-plan-name").textContent = status.isCustom ? "Formule sur mesure" : status.isTrial ? "Essai gratuit" : `Forfait ${status.planName}`;
  $("#sidebar-plan-badge").classList.toggle("hidden", !status.blocked);
  $("#sidebar-plan-badge").className = `badge danger${status.blocked ? "" : " hidden"}`;
  $("#sidebar-plan-badge").textContent = "Épuisé";
  $("#sidebar-plan-bar").style.width = `${percent}%`;
  $("#sidebar-plan-bar").parentElement.className = `progress${status.blocked ? " danger" : percent >= 80 ? " warning" : ""}`;
  $("#sidebar-plan-usage").textContent = `${count(status.messagesUsed)} / ${count(status.messageLimit)} messages`;
  $("#sidebar-plan-cta").classList.toggle("hidden", !low || status.isCustom);
  card.classList.remove("hidden");
}

export async function refreshBillingBanner() {
  const banner = $("#billing-banner");
  if (!banner) return;
  const status = await getBillingStatus({ fresh: true });
  renderSidebarPlan(status);
  applyPlanFeatures(status);
  const low = status && status.enforced && status.messageLimit > 0 && status.remainingMessages / status.messageLimit <= 0.2;
  if (!status || !status.enforced || (!status.blocked && !low)) {
    banner.classList.add("hidden");
    banner.textContent = "";
    return;
  }
  if (status.isCustom) {
    // Formule sur mesure : pas de forfait à acheter. Le client contacte Brayano Service pour relever sa limite.
    const customText = status.blocked
      ? (status.status === "EXPIRED"
        ? "Votre formule sur mesure est en pause : l'agent ne répond plus à vos clients. Contactez Brayano Service."
        : "Vous avez utilisé tous les messages prévus ce mois-ci : l'agent ne répond plus à vos clients jusqu'au mois prochain. Contactez Brayano Service pour relever votre limite.")
      : `Il vous reste ${count(status.remainingMessages)} messages de l'agent sur ${count(status.messageLimit)} ce mois-ci.`;
    banner.className = `app-banner ${status.blocked ? "danger is-blocked" : "warning"}`;
    banner.innerHTML = `${icon(status.blocked ? "alert" : "info")}<span class="banner-text">${escapeHtml(customText)}</span><a class="btn btn-sm btn-secondary" href="${CONTACT_URL}" target="_blank" rel="noopener">Contacter Brayano Service</a>`;
    return;
  }
  const noun = status.isTrial ? "messages d'essai" : "messages de l'agent";
  const text = status.blocked
    ? (status.isTrial
      ? "Votre essai gratuit est terminé : l'agent ne répond plus à vos clients. Choisissez un forfait pour le réactiver."
      : status.status === "EXPIRED" && status.remainingMessages > 0
        ? "Votre abonnement est terminé : l'agent ne répond plus à vos clients. Renouvelez votre forfait pour le réactiver."
        : "Vous avez utilisé tous les messages de votre forfait : l'agent ne répond plus à vos clients. Passez à un forfait supérieur.")
    : `Il vous reste ${count(status.remainingMessages)} ${noun} sur ${count(status.messageLimit)}.`;
  banner.className = `app-banner ${status.blocked ? "danger is-blocked" : "warning"}`;
  banner.innerHTML = `${icon(status.blocked ? "alert" : "info")}<span class="banner-text">${escapeHtml(text)}</span><button type="button" class="btn btn-sm btn-secondary">Voir les forfaits</button>`;
  banner.querySelector("button").onclick = () => $('.nav-item[data-view="billing"]')?.click();
}

/* --------------------------------------------------------------- page */

const FEATURE_LINES = (features) => [
  { on: true, text: "Réponses automatiques 24h/24, produits, photos, commandes et rendez-vous" },
  { on: features.broadcasts, text: "Messages groupés" },
  { on: features.followUps, text: "Relances automatiques des clients" },
  { on: features.teamMembers > 0, text: features.teamMembers > 0 ? `${features.teamMembers} employé${features.teamMembers > 1 ? "s" : ""} dans la même boîte` : "Employés" },
];

function customStatusMarkup(status) {
  const used = status.messagesUsed;
  const percent = status.messageLimit ? Math.min(100, Math.round((used / status.messageLimit) * 100)) : 0;
  const tone = status.blocked ? "danger" : percent >= 80 ? "warning" : "";
  const paused = status.status === "EXPIRED";
  const badge = paused ? '<span class="badge warning">En pause</span>' : '<span class="badge success">Active</span>';
  const alert = status.blocked
    ? `<div class="alert danger billing-alert">${icon("alert")}<div class="alert-body"><p class="alert-title">L'agent ne répond plus à vos clients</p><p>${paused ? "Votre formule est en pause." : "Tous les messages prévus ce mois-ci sont utilisés ; le compteur repart à zéro au début de la prochaine période."} Contactez Brayano Service pour ${paused ? "la réactiver" : "relever votre limite"}. Vous pouvez toujours répondre vous-même dans « Conversations ».</p></div></div>`
    : "";
  const lines = FEATURE_LINES(status.features).map((line) => `<li class="${line.on ? "" : "is-off"}">${icon(line.on ? "check" : "close", "icon-sm")}<span>${escapeHtml(line.text)}${line.on ? "" : " (non incluse)"}</span></li>`).join("");
  return `
    <div class="billing-status-main">
      <div class="billing-status-plan">
        <p class="eyebrow">Votre formule</p>
        <h2>Formule sur mesure ${badge}</h2>
        <p class="muted">${icon("shield", "icon-sm")} Gérée directement par Brayano Service : rien à payer dans l'application.</p>
      </div>
      <div class="billing-count"><strong>${count(status.remainingMessages)}</strong><span>message${status.remainingMessages > 1 ? "s" : ""} restant${status.remainingMessages > 1 ? "s" : ""}</span></div>
    </div>
    <div class="billing-usage">
      <div class="progress progress-lg ${tone}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="Messages utilisés"><span style="width:${percent}%"></span></div>
      <p class="billing-meter-label"><span>${count(used)} utilisé${used > 1 ? "s" : ""} sur ${count(status.messageLimit)} ce mois-ci</span><b>${percent}&nbsp;%</b></p>
    </div>
    <ul class="billing-custom-features">${lines}</ul>
    ${alert}
    <div class="billing-custom-contact">
      <p class="muted">Pour changer votre limite de messages ou ajouter une fonction, écrivez à Brayano Service.</p>
      <a class="btn btn-secondary" href="${CONTACT_URL}" target="_blank" rel="noopener">${icon("whatsapp", "icon-sm")}Contacter Brayano Service</a>
    </div>`;
}

function statusMarkup(status) {
  if (status.isCustom) return customStatusMarkup(status);
  const used = status.messagesUsed;
  const percent = status.messageLimit ? Math.min(100, Math.round((used / status.messageLimit) * 100)) : 0;
  const tone = status.blocked ? "danger" : percent >= 80 ? "warning" : "";
  const renewal = status.expiresAt ? `${status.status === "ACTIVE" ? "Valable jusqu'au" : "Terminé depuis le"} ${new Date(status.expiresAt).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}` : "";
  const badge = status.isTrial ? '<span class="badge info">Essai gratuit</span>' : status.status === "ACTIVE" ? '<span class="badge success">Actif</span>' : '<span class="badge warning">Terminé</span>';
  const alert = status.blocked
    ? `<div class="alert danger billing-alert">${icon("alert")}<div class="alert-body"><p class="alert-title">L'agent ne répond plus à vos clients</p><p>Choisissez un forfait ci-dessous pour le réactiver. Vous pouvez toujours répondre vous-même dans « Conversations ».</p></div></div>`
    : !status.enforced
      ? `<div class="alert neutral billing-alert">${icon("info")}<div class="alert-body">Les forfaits ne sont pas encore appliqués : l'agent répond normalement à vos clients. Vos messages sont déjà comptés pour que vous voyiez votre consommation.</div></div>`
      : "";
  return `
    <div class="billing-status-main">
      <div class="billing-status-plan">
        <p class="eyebrow">Votre forfait actuel</p>
        <h2>${escapeHtml(status.planName)} ${badge}</h2>
        ${renewal ? `<p class="muted">${icon("calendar", "icon-sm")} ${escapeHtml(renewal)}</p>` : ""}
      </div>
      <div class="billing-count"><strong>${count(status.remainingMessages)}</strong><span>message${status.remainingMessages > 1 ? "s" : ""} restant${status.remainingMessages > 1 ? "s" : ""}</span></div>
    </div>
    <div class="billing-usage">
      <div class="progress progress-lg ${tone}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="Messages utilisés"><span style="width:${percent}%"></span></div>
      <p class="billing-meter-label"><span>${count(used)} utilisé${used > 1 ? "s" : ""} sur ${count(status.messageLimit)} ${status.isTrial ? "(essai gratuit)" : "ce mois-ci"}</span><b>${percent}&nbsp;%</b></p>
    </div>
    ${alert}`;
}

function planCardMarkup(plan, status) {
  const current = status && !status.isTrial && status.plan === plan.key && status.status === "ACTIVE";
  const popular = plan.key === "pro" && !current;
  return `
    <article class="card plan-card${current ? " is-current" : ""}${popular ? " is-popular" : ""}">
      ${current ? '<span class="plan-badge badge success">Votre forfait</span>' : popular ? '<span class="plan-badge badge info">Le plus choisi</span>' : ""}
      <h3>${escapeHtml(plan.name)}</h3>
      <p class="plan-tagline">${escapeHtml(plan.tagline)}</p>
      <p class="plan-price"><strong>${escapeHtml(count(plan.amount))}</strong><span>FCFA / mois</span></p>
      <ul>${plan.highlights.map((line) => `<li>${icon("check", "icon-sm")}<span>${escapeHtml(line)}</span></li>`).join("")}</ul>
      <button type="button" class="btn btn-lg btn-block ${current ? "btn-secondary" : popular ? "btn-primary" : "btn-soft"}" data-choose="${escapeHtml(plan.key)}">${current ? "Renouveler" : "Choisir ce forfait"}</button>
    </article>`;
}

export async function loadBilling() {
  const [status, plans] = await Promise.all([
    getBillingStatus({ fresh: true }),
    plansData ? Promise.resolve(plansData) : api("/billing/plans").catch(() => null),
  ]);
  if (plans) plansData = plans;
  const statusBox = $("#billing-status");
  renderSidebarPlan(status);
  applyPlanFeatures(status);
  statusBox.innerHTML = status ? statusMarkup(status) : `<div class="empty"><span class="empty-icon">${icon("alert")}</span><p class="empty-title">Forfait indisponible</p><p class="empty-text">Impossible de charger votre forfait pour le moment. Réessayez dans un instant.</p></div>`;
  // Un client sur mesure ne choisit pas de forfait : la grille des forfaits et la mention du paiement en ligne disparaissent.
  const custom = Boolean(status?.isCustom);
  $(".billing-plans-section")?.classList.toggle("hidden", custom);
  $("#billing-view .page-subtitle").textContent = custom
    ? "Suivez la consommation de votre formule sur mesure, gérée directement par Brayano Service."
    : "Suivez votre consommation et choisissez le forfait qui correspond à votre activité. Le paiement se fait en ligne, en toute sécurité.";
  const grid = $("#billing-plans");
  grid.innerHTML = plansData && !custom ? plansData.plans.map((plan) => planCardMarkup(plan, status)).join("") : "";
  $$("[data-choose]", grid).forEach((button) => {
    button.onclick = () => openPayment(button.dataset.choose);
  });
  void loadReferral();
  if (plansData?.supportEmail) $("#billing-support").innerHTML = `Une question ? Écrivez-nous à <a href="mailto:${escapeHtml(plansData.supportEmail)}">${escapeHtml(plansData.supportEmail)}</a>.`;
}

/* ---------------------------------------------------------- parrainage */
async function loadReferral() {
  const card = $("#referral-card");
  if (!card) return;
  let data;
  try {
    data = await api(`/organizations/${getState().organizationId}/referral`);
  } catch {
    card.classList.add("hidden");
    return;
  }
  const message = `J’utilise Brayano : un agent IA qui répond à mes clients sur WhatsApp, même la nuit. Essaie avec mon lien : ${data.link}`;
  card.innerHTML = `
    <div class="setting-row">
      <span class="icon-tile primary-tile" aria-hidden="true">${icon("gift")}</span>
      <div class="setting-text">
        <h2 class="setting-title" id="referral-title">Parrainez un commerçant, gagnez un mois offert</h2>
        <p class="setting-desc">Quand un commerçant inscrit avec votre lien paie son premier forfait, vous recevez ${escapeHtml(data.rewardDays)} jours gratuits.</p>
      </div>
    </div>
    <div class="shop-link">
      <span class="shop-url">${escapeHtml(data.link)}</span>
      <div class="shop-link-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="referral-copy">${icon("copy", "icon-sm")}Copier le lien</button>
        <a class="btn btn-secondary btn-sm" href="https://wa.me/?text=${encodeURIComponent(message)}" target="_blank" rel="noopener noreferrer">${icon("whatsapp", "icon-sm")}Partager sur WhatsApp</a>
      </div>
    </div>
    <p class="muted">Code : <strong>${escapeHtml(data.code)}</strong> · ${escapeHtml(data.referrals)} inscrit(s) · ${escapeHtml(data.rewarded)} mois gagné(s)${data.pendingDays ? ` · ${escapeHtml(data.pendingDays)} jours ajoutés à votre prochain forfait` : ""}</p>`;
  card.classList.remove("hidden");
  $("#referral-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(data.link);
      showToast("Lien copié.", "success");
    } catch {
      showToast(data.link, "info");
    }
  };
}

/* ----------------------------------------------------------- paiement */

let releasePaymentFocus = null;

function closePayment() {
  clearTimeout(pollTimer);
  paying = null;
  if ($("#billing-pay").classList.contains("hidden")) return;
  $("#billing-pay").classList.add("hidden");
  releasePaymentFocus?.();
  releasePaymentFocus = null;
  unlockScroll();
}

/** Pré-remplit le pays et le numéro avec le numéro WhatsApp déclaré de l'entreprise (une seule fois, sans écraser une saisie). */
async function prefillPaymentPhone() {
  const country = $("#billing-pay-country");
  const local = $("#billing-pay-phone");
  if (!country || !local || local.value) return;
  try {
    const info = await api(`/organizations/${getState().organizationId}/whatsapp/status`);
    if (info?.declaredNumber && !local.value) setPhoneFieldFromDigits(country, local, info.declaredNumber);
  } catch {
    // Pas de numéro déclaré ou API indisponible : le propriétaire saisit son numéro lui-même.
  }
}

function openPayment(planKey) {
  const plan = plansData?.plans.find((entry) => entry.key === planKey);
  if (!plan || statusCache.value?.isCustom) return;
  paying = { plan };
  populateCountrySelect($("#billing-pay-country"));
  void prefillPaymentPhone();
  $("#billing-pay-title").textContent = `Payer le forfait ${plan.name}`;
  $("#billing-pay-amount").textContent = `${money(plan.amount)} pour 30 jours`;
  $("#billing-pay-form").classList.remove("hidden");
  $("#billing-pay-wait").classList.add("hidden");
  $("#billing-pay-submit").disabled = false;
  $("#billing-pay").classList.remove("hidden");
  lockScroll();
  releasePaymentFocus = trapFocus($("#billing-pay"));
  $("#billing-pay-phone").focus();
}

async function submitPayment(event) {
  event.preventDefault();
  if (!paying) return;
  const phone = readPhoneField($("#billing-pay-country"), $("#billing-pay-phone"));
  if (!phone) {
    showToast("Indiquez votre numéro de téléphone.", "error");
    return;
  }
  const button = $("#billing-pay-submit");
  button.disabled = true;
  try {
    const result = await api("/billing/checkout/chariow", { method: "POST", body: JSON.stringify({ plan: paying.plan.key, phone }) });
    $("#billing-pay-form").classList.add("hidden");
    $("#billing-pay-wait").classList.remove("hidden");
    $("#billing-pay-wait-text").textContent = "Redirection vers la page de paiement sécurisée...";
    window.location.href = result.checkoutUrl;
  } catch (error) {
    button.disabled = false;
    showToast(error.message || "Le paiement n'est pas disponible pour le moment.", "error");
  }
}

/**
 * Après un paiement Chariow, le client revient sur le tableau de bord (CLIENT_DASHBOARD_URL?chariow=done).
 * L'abonnement est déjà activé côté serveur par le webhook Chariow, indépendamment de ce retour : on
 * se contente ici de réinterroger « Mon forfait » jusqu'à voir le changement, pour ne pas laisser
 * l'utilisateur sur un écran visiblement pas encore à jour juste après avoir payé.
 */
export async function handleChariowReturn() {
  showToast("Paiement reçu, confirmation de votre forfait en cours…", "info");
  const startedAt = Date.now();
  const before = await getBillingStatus().catch(() => null);
  const planBefore = before?.plan ?? null;
  const expiresBefore = before?.expiresAt ?? null;
  const tick = async () => {
    statusCache = { at: 0, value: null };
    const status = await getBillingStatus({ fresh: true }).catch(() => null);
    await loadBilling().catch(() => undefined);
    void refreshBillingBanner();
    // Nouveau forfait, ou même forfait prolongé (renouvellement) : dans les deux cas le paiement est pris en compte.
    if (status && status.status === "ACTIVE" && (status.plan !== planBefore || status.expiresAt !== expiresBefore)) {
      showToast("Paiement confirmé : votre forfait est activé. Merci !", "success");
      return;
    }
    if (Date.now() - startedAt > POLL_MAX_MS) return;
    pollTimer = setTimeout(() => void tick(), POLL_MS);
  };
  await tick();
}

export function initBilling() {
  $("#billing-pay-form").onsubmit = submitPayment;
  $("#billing-pay-close").onclick = closePayment;
  // Changement de page ou déconnexion : la fenêtre de paiement ne reste pas ouverte par-dessus autre chose.
  document.addEventListener("brayano:close-overlays", closePayment);
  $("#billing-pay-cancel").onclick = closePayment;
  $("#billing-pay").addEventListener("click", (event) => {
    if (event.target.id === "billing-pay") closePayment();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#billing-pay").classList.contains("hidden")) closePayment();
  });
}
