import type { FastifyInstance } from "fastify";
import { pingDatabase } from "../database/client.js";

/** landingPage : le site est servi par ce serveur, « / » affiche alors la page d'accueil (voir dashboard.route.ts). */
export async function healthRoute(app: FastifyInstance, options: { landingPage?: boolean } = {}) {
  if (!options.landingPage) {
    app.get("/", async () => ({
      status: "ok",
      timestamp: new Date().toISOString(),
    }));
  }

  app.get("/health", async () => {
    return {
      status: "ok",
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/health/db", async (_request, reply) => {
    try {
      await pingDatabase();
      return { status: "ok", database: "connected" };
    } catch (error) {
      app.log.error(error);
      reply.status(503);
      return { status: "error", database: "unreachable" };
    }
  });
}
