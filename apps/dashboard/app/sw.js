/*
 * Service worker de l'application installée (Android, iPhone, ordinateur).
 * Règle simple : le réseau d'abord, toujours. La copie gardée sur le téléphone ne sert que si la connexion
 * tombe, pour afficher le tableau de bord au lieu d'une page d'erreur du navigateur. Ainsi, après chaque mise
 * en ligne, les commerçants ont la nouvelle version sans rien faire.
 * Seuls les fichiers du site passent ici (/app/, /src/, /assets/) : jamais les appels à l'API, même quand elle est
 * à la même adresse que le site (ils contiennent les conversations des clients), ni ce qui n'est pas une lecture (GET).
 */
const CACHE = "brayano-app-v2";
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
  if (url.origin !== self.location.origin || !/^\/(?:app|src|assets)\//.test(url.pathname)) return;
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

/* ----- Notifications sur le téléphone ----- */

// Le serveur envoie { title, body, url, tag } : url est la page du tableau de bord à ouvrir (ex. « #/conversations/… »).
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Brayano IA";
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "",
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    icon: "../assets/app-icon-192.png",
    badge: "../assets/app-icon-192.png",
    lang: "fr",
    data: { url: data.url || "" },
  }));
});

// Toucher la notification : on rouvre l'application (ou on la ramène au premier plan) sur la bonne page.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const hash = String(event.notification.data?.url || "");
  const target = new URL(self.registration.scope);
  target.hash = hash.startsWith("#") ? hash.slice(1) : "";
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((client) => new URL(client.url).pathname.startsWith(new URL(self.registration.scope).pathname));
    if (open) {
      await open.focus();
      if (target.hash) open.postMessage({ type: "brayano:open", hash: target.hash });
      return;
    }
    await self.clients.openWindow(target.href);
  })());
});
