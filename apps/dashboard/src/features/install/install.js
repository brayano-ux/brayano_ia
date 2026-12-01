import { confirmDialog } from "../../ui/confirm.js";
import { showToast } from "../../utils/dom.js";

/**
 * Application installable : le tableau de bord s'installe sur l'écran d'accueil du téléphone (Android, iPhone)
 * ou de l'ordinateur, s'ouvre en plein écran avec son icône, comme une application du magasin.
 *
 * - Android / Chrome / Edge : le navigateur propose l'installation ; on garde sa proposition pour l'ouvrir au
 *   moment où le commerçant touche « Installer l'application ».
 * - iPhone / iPad : Safari n'a pas de bouton d'installation automatique ; on explique les deux gestes à faire.
 * - Déjà installée (ouverte depuis l'icône) : le bouton disparaît.
 */
let deferredPrompt = null;

const isStandalone = () => window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function setVisible(visible) {
  document.querySelectorAll("[data-install-app]").forEach((button) => button.classList.toggle("hidden", !visible));
}

function refresh() {
  if (isStandalone()) return setVisible(false);
  setVisible(Boolean(deferredPrompt) || isIos());
}

async function install() {
  if (deferredPrompt) {
    const prompt = deferredPrompt;
    deferredPrompt = null;
    prompt.prompt();
    const choice = await prompt.userChoice.catch(() => null);
    if (choice?.outcome === "accepted") showToast("Installation en cours : l'icône Brayano IA arrive sur votre écran d'accueil.", "success");
    refresh();
    return;
  }
  if (isIos()) {
    await confirmDialog({
      title: "Installer Brayano IA sur votre iPhone",
      message: "1. Dans Safari, touchez le bouton Partager (le carré avec une flèche vers le haut), en bas de l'écran.\n\n2. Choisissez « Sur l'écran d'accueil », puis touchez « Ajouter ».\n\nL'icône Brayano IA apparaît alors sur votre écran d'accueil, comme une application.",
      confirmLabel: "J'ai compris",
      cancelLabel: "Fermer",
      iconName: "download",
    });
  }
}

export function initInstallApp() {
  if (window.__brayanoInstallPrompt) {
    deferredPrompt = window.__brayanoInstallPrompt;
    window.__brayanoInstallPrompt = null;
  }
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event;
    refresh();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    refresh();
  });
  document.addEventListener("click", (event) => {
    if (event.target.closest?.("[data-install-app]")) install();
  });
  refresh();

  // Service worker : nécessaire à l'installation. Le navigateur ne l'accepte qu'en https (ou en local).
  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register(new URL("../../../app/sw.js", import.meta.url), { scope: new URL("../../../app/", import.meta.url).pathname }).catch(() => {});
  }
}
