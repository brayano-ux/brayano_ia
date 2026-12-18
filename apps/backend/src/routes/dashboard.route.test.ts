import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../app.js";
import { isSitePath, resolveSiteDirectory } from "./dashboard.route.js";

describe("site et tableau de bord servis par le serveur", () => {
  let root: string;
  let app: FastifyInstance;

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), "brayano-site-"));
    mkdirSync(path.join(root, "app"));
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "e2e"));
    writeFileSync(path.join(root, "index.html"), "<h1>Accueil</h1>");
    writeFileSync(path.join(root, "app", "index.html"), "<h1>Tableau de bord</h1>");
    writeFileSync(path.join(root, "src", "app.js"), "console.log('ok');");
    writeFileSync(path.join(root, "e2e", "smoke.cjs"), "secret");
    app = await buildServer({ restoreConnections: false, dashboardDir: root });
  });

  afterAll(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("sert la page d'accueil, le tableau de bord et ses fichiers sans connexion", async () => {
    const home = await app.inject({ method: "GET", url: "/" });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain("Accueil");

    const dashboard = await app.inject({ method: "GET", url: "/app/" });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.body).toContain("Tableau de bord");
    expect(dashboard.headers["cache-control"]).toBe("no-cache");
    expect(dashboard.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");

    const redirect = await app.inject({ method: "GET", url: "/app" });
    expect(redirect.statusCode).toBe(301);
    expect(redirect.headers.location).toBe("/app/");

    const script = await app.inject({ method: "GET", url: "/src/app.js" });
    expect(script.statusCode).toBe(200);
  });

  it("indique aux pages que l'API est à la même adresse", async () => {
    const config = await app.inject({ method: "GET", url: "/runtime-config.js" });
    expect(config.statusCode).toBe(200);
    expect(config.headers["content-type"]).toContain("javascript");
    expect(config.body).toContain("window.location.origin");
  });

  it("ne sert pas les tests du navigateur et garde l'API protégée", async () => {
    const tests = await app.inject({ method: "GET", url: "/e2e/smoke.cjs" });
    expect(tests.statusCode).not.toBe(200);
    expect(tests.body).not.toContain("secret");
    const api = await app.inject({ method: "GET", url: "/organizations/x/products" });
    expect(api.statusCode).toBe(401);
    expect(api.headers["referrer-policy"]).toBe("no-referrer");
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toMatchObject({ status: "ok" });
  });

  it("reconnaît les chemins du site et ignore un dossier inutilisable", () => {
    expect(isSitePath("GET", "/app/?source=android")).toBe(true);
    expect(isSitePath("GET", "/robots.txt")).toBe(true);
    expect(isSitePath("POST", "/app/")).toBe(false);
    expect(isSitePath("GET", "/organizations/x")).toBe(false);
    expect(isSitePath("GET", "/me")).toBe(false);
    expect(resolveSiteDirectory("")).toBeNull();
    expect(resolveSiteDirectory(path.join(root, "absent"))).toBeNull();
  });
});
