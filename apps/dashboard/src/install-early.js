// Garde la proposition d'installation du navigateur si elle arrive avant le chargement de l'application
// (visites suivantes, quand le service worker est déjà en place). install.js la reprend ensuite.
window.addEventListener("beforeinstallprompt", function (event) {
  event.preventDefault();
  window.__brayanoInstallPrompt = event;
});
