import { api } from "../../services/api.js";
import { isAuthenticated } from "../../services/storage.js";
import { openDrawer } from "../../ui/drawer.js";
import { $, escapeHtml, showToast } from "../../utils/dom.js";

/**
 * Notifications sur le téléphone (Web Push).
 *
 * - Android (Chrome, application installée ou non) et ordinateur : activables directement.
 * - iPhone : seulement depuis l'application installée sur l'écran d'accueil (iOS 16.4 et plus). Dans Safari,
 *   on propose d'abord d'installer l'application.
 * - Chaque appareil est rattaché à la personne connectée ; à la déconnexion, il cesse de recevoir.
 * - Rien n'apparaît si le serveur n'a pas ses clés de notification (fonction désactivée).
 */
const DISMISS_KEY = "brayano_push_banner_dismissed";
let state = null; // réponse du serveur : { enabled, publicKey, devices, categories }
let endpoint = null; // abonnement de ce navigateur, s'il existe

const supported = () => window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;
/** iPhone ouvert dans Safari : les notifications n'existent qu'une fois l'application installée. */
const needsInstall = () => isIos() && !isStandalone();

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((char) => char.charCodeAt(0)));
}

async function registration() {
  // install.js enregistre le service worker au démarrage ; on attend qu'il soit prêt (quelques secondes au plus).
  return Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => setTimeout(() => reject(new Error("service worker indisponible")), 8000))]);
}

async function currentSubscription() {
  if (!supported()) return null;
  try {
    return await (await registration()).pushManager.getSubscription();
  } catch {
    return null;
  }
}

function readDismissed() {
  try {
    return localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

function permission() {
  return "Notification" in window ? Notification.permission : "default";
}

function render() {
  const available = Boolean(state?.enabled);
  document.querySelectorAll("[data-open-push]").forEach((element) => element.classList.toggle("hidden", !available));
  const active = Boolean(endpoint) && permission() === "granted";
  const blocked = permission() === "denied";

  const banner = $("#push-banner");
  if (banner) banner.classList.toggle("hidden", !available || active || blocked || readDismissed() || (!supported() && !needsInstall()));
  if (!available) return;

  const title = $("#push-status-title");
  const text = $("#push-status-text");
  const tile = $("#push-status-icon");
  let status;
  if (active) status = ["Activées sur ce téléphone", "Vous serez prévenu même quand l’application est fermée.", "success"];
  else if (blocked) status = ["Bloquées par le téléphone", "Autorisez-les dans les réglages : touchez le cadenas à gauche de l’adresse (ou Paramètres du téléphone → Applications → Chrome → Notifications), puis revenez ici.", "danger"];
  else if (needsInstall()) status = ["Installez d’abord l’application", "Sur iPhone, les notifications marchent seulement depuis l’icône Brayano IA de l’écran d’accueil : installez l’application, ouvrez-la, puis revenez ici.", "warning"];
  else if (!supported()) status = ["Non disponibles sur ce navigateur", "Ouvrez Brayano IA dans Chrome (Android) ou depuis l’application installée pour recevoir des notifications.", "warning"];
  else status = ["Désactivées sur ce téléphone", "Activez-les pour être prévenu tout de suite quand un client a besoin de vous.", ""];
  title.textContent = status[0];
  text.textContent = status[1];
  tile.className = `icon-tile ${status[2] || "primary-tile"}`;

  $("#push-enable").classList.toggle("hidden", active || blocked || needsInstall() || !supported());
  $("#push-install").classList.toggle("hidden", !needsInstall());
  $("#push-test").classList.toggle("hidden", !active);
  $("#push-disable").classList.toggle("hidden", !active);

  $("#push-categories-section").classList.toggle("hidden", !state.categories?.length);
  $("#push-categories").innerHTML = (state.categories || []).map((category) => `
    <li class="push-category">
      <span>${escapeHtml(category.label)}</span>
      <label class="switch"><input type="checkbox" data-push-category="${escapeHtml(category.key)}" ${category.enabled ? "checked" : ""} aria-label="${escapeHtml(category.label)}" /><span class="switch-track" aria-hidden="true"></span></label>
    </li>`).join("");
}

async function saveOnServer(subscription) {
  state = await api("/push/subscriptions", { method: "POST", body: JSON.stringify(subscription.toJSON()) });
  endpoint = subscription.endpoint;
}

async function enable() {
  if (!state?.enabled || !state.publicKey) return;
  if (needsInstall()) {
    openPushDrawer();
    return;
  }
  if (!supported()) {
    showToast("Ce navigateur ne permet pas les notifications. Ouvrez Brayano IA dans Chrome.", "error");
    return;
  }
  const buttons = document.querySelectorAll("[data-push-enable]");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const answer = await Notification.requestPermission();
    if (answer !== "granted") {
      showToast(answer === "denied" ? "Notifications refusées. Vous pourrez les autoriser plus tard dans les réglages du téléphone." : "Notifications non activées.", "error");
      return;
    }
    const reg = await registration();
    const existing = await reg.pushManager.getSubscription();
    const subscription = existing || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(state.publicKey) });
    await saveOnServer(subscription);
    showToast("Notifications activées sur ce téléphone.", "success");
  } catch (error) {
    // Erreurs du navigateur en anglais (« Registration failed… ») : on donne au commerçant une piste concrète.
    const fromBrowser = /registration|push service|abort/i.test(String(error?.message || ""));
    showToast(fromBrowser
      ? "Le téléphone n’a pas pu activer les notifications. Mettez Chrome à jour, vérifiez votre connexion, puis réessayez."
      : `Activation impossible : ${error?.message || "réessayez dans un instant."}`, "error");
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
    render();
  }
}

async function disable() {
  const subscription = await currentSubscription();
  const target = subscription?.endpoint || endpoint;
  try {
    if (target) state = await api("/push/subscriptions", { method: "DELETE", body: JSON.stringify({ endpoint: target }) });
    await subscription?.unsubscribe();
    endpoint = null;
    showToast("Notifications désactivées sur ce téléphone.", "info");
  } catch (error) {
    showToast(error.message || "Désactivation impossible.", "error");
  }
  render();
}

async function sendTest() {
  const button = $("#push-test");
  button.disabled = true;
  try {
    const { delivered } = await api("/push/test", { method: "POST" });
    showToast(delivered ? "Notification envoyée : elle arrive dans quelques secondes." : "Aucun appareil n’a reçu l’essai. Désactivez puis réactivez les notifications.", delivered ? "success" : "error");
  } catch (error) {
    showToast(error.message || "Essai impossible.", "error");
  } finally {
    button.disabled = false;
  }
}

async function toggleCategory(input) {
  const key = input.dataset.pushCategory;
  input.disabled = true;
  try {
    state = await api("/push/preferences", { method: "PUT", body: JSON.stringify({ [key]: input.checked }) });
  } catch (error) {
    input.checked = !input.checked;
    showToast(error.message || "Réglage non enregistré.", "error");
  } finally {
    input.disabled = false;
  }
}

export function openPushDrawer() {
  // Sur téléphone, le menu « Plus » se referme : le panneau des notifications prend sa place.
  if ($("#sidebar")?.classList.contains("mobile-open")) $("#sidebar-close")?.click();
  render();
  openDrawer($("#push-drawer"));
}

/** Après la connexion : état du serveur, et rattache l'abonnement de ce navigateur à la personne connectée. */
export async function loadPush() {
  if (!isAuthenticated()) return;
  try {
    state = await api("/push");
  } catch {
    state = null;
  }
  endpoint = null;
  if (state?.enabled && permission() === "granted") {
    const subscription = await currentSubscription();
    if (subscription) await saveOnServer(subscription).catch(() => undefined);
  }
  render();
}

export function initPush() {
  document.addEventListener("click", (event) => {
    const target = event.target.closest?.("[data-push-enable], [data-push-dismiss], [data-open-push], #push-test, #push-disable");
    if (!target) return;
    if (target.matches("[data-push-enable]")) void enable();
    else if (target.matches("[data-push-dismiss]")) {
      try { localStorage.setItem(DISMISS_KEY, "1"); } catch { /* stockage indisponible : le bandeau reviendra */ }
      render();
    } else if (target.matches("[data-open-push]")) openPushDrawer();
    else if (target.id === "push-test") void sendTest();
    else if (target.id === "push-disable") void disable();
  });
  document.addEventListener("change", (event) => {
    if (event.target.matches?.("[data-push-category]")) void toggleCategory(event.target);
  });
  // Notification touchée alors que l'application était déjà ouverte : on va sur la page concernée.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.type !== "brayano:open" || typeof event.data.hash !== "string") return;
      if (!event.data.hash.startsWith("#/") || window.location.hash === event.data.hash) return;
      window.location.hash = event.data.hash;
    });
  }
  // Déconnexion : ce téléphone ne doit plus recevoir les notifications de la personne qui part.
  document.addEventListener("brayano:before-logout", () => {
    if (endpoint) void api("/push/subscriptions", { method: "DELETE", body: JSON.stringify({ endpoint }) }).catch(() => undefined);
    endpoint = null;
    state = null;
    void currentSubscription().then((subscription) => subscription?.unsubscribe()).catch(() => undefined);
    render();
  });
}
