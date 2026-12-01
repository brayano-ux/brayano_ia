/*
 * Service worker de l'application installée (Android, iPhone, ordinateur).
 * Règle simple : le réseau d'abord, toujours. La copie gardée sur le téléphone ne sert que si la connexion
 * tombe, pour afficher le tableau de bord au lieu d'une page d'erreur du navigateur. Ainsi, après chaque mise
 * en ligne, les commerçants ont la nouvelle version sans rien faire.
 * Les appels au serveur de l'agent (autre domaine) et tout ce qui n'est pas une lecture (GET) ne passent pas ici.
 */
const CACHE = "brayano-app-v1";
const SHELL = ["./", "../src/app.js", "../src/bootstrap.js", "../assets/logo-mark.png", "../assets/fonts/inter-latin-wght-normal.woff2"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith("brayano-app-") && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request, { ignoreSearch: request.mode === "navigate" });
        if (cached) return cached;
        if (request.mode === "navigate") return (await caches.match("./")) || Response.error();
        return Response.error();
      }),
  );
});
