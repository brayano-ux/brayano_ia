import { existsSync } from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

/**
 * Site et tableau de bord servis par ce serveur (un seul service : même adresse pour les pages et pour l'API).
 * Activé seulement si DASHBOARD_DIR désigne le dossier apps/dashboard (voir le Dockerfile à la racine du dépôt).
 */

const SITE_DIRECTORIES = ["/app/", "/assets/", "/src/", "/assistant-whatsapp/", "/fonctionnalites/"];
const SITE_ROOT_FILE = /^\/[\w.-]+\.(?:html|css|js|txt|xml|webmanifest|png|ico|svg)$/i;
const LONG_CACHE = /\.(?:png|jpe?g|webp|svg|ico|woff2?)$/i;

/** Page ou fichier du site (lecture seule, sans connexion). Les routes de l'API n'ont jamais cette forme. */
export function isSitePath(method: string, url: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const pathname = url.split("?")[0] ?? "";
  return pathname === "/" || pathname === "/app" || SITE_DIRECTORIES.some((prefix) => pathname.startsWith(prefix)) || SITE_ROOT_FILE.test(pathname);
}

/** Dossier du site s'il est utilisable (il contient app/index.html), sinon null : le serveur reste une API seule. */
export function resolveSiteDirectory(directory: string | undefined): string | null {
  if (!directory?.trim()) return null;
  const root = path.resolve(directory.trim());
  return existsSync(path.join(root, "app", "index.html")) ? root : null;
}

export async function registerSite(app: FastifyInstance, root: string) {
  // Lu par les pages avant tout autre script : l'API est à la même adresse que la page.
  app.get("/runtime-config.js", async (_request, reply) => {
    reply.header("Cache-Control", "no-cache").type("application/javascript; charset=utf-8");
    return "window.API_BASE_URL = window.location.origin;\n";
  });

  await app.register(fastifyStatic, {
    root,
    prefix: "/",
    index: ["index.html"],
    redirect: true,
    cacheControl: false,
    // Jamais les tests du navigateur ni leurs dépendances, même s'ils se trouvent dans le dossier.
    allowedPath: (pathName) => !/(?:^|\/)(?:e2e|node_modules)(?:\/|$)/.test(pathName),
    setHeaders: (response, filePath) => {
      // Pas de numéro de version dans les noms de fichiers : le navigateur revérifie le code à chaque visite (ETag).
      response.setHeader("Cache-Control", LONG_CACHE.test(filePath) ? "public, max-age=86400" : "no-cache");
    },
  });
}
