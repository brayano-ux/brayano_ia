import Fastify, { type FastifyRequest } from "fastify";
import { onboardingRoute } from "./onboarding/onboarding.route.js";
import { env } from "./config/env.js";
import { appointmentsRoute } from "./appointments/appointments.route.js";
import { configAssistantRoute } from "./config-assistant/config-assistant.route.js";
import { supportAssistantRoute } from "./support-assistant/support-assistant.route.js";
import { adminRoute } from "./routes/admin.route.js";
import { landingViewsRoute } from "./analytics/landing-views.route.js";
import { aiCorrectionsRoute } from "./ai/corrections.route.js";
import { statsRoute } from "./analytics/stats.route.js";
import { broadcastsRoute } from "./broadcasts/broadcasts.route.js";
import { teamRoute } from "./team/team.route.js";
import { pushRoute } from "./routes/push.route.js";
import { ignoredContactsRoute } from "./contacts/ignored-contacts.route.js";
import { ownerControlRoute } from "./owner-control/owner-control.route.js";
import { creditsRoute } from "./credits/credits.route.js";
import { shopRoute } from "./shop/shop.route.js";
import { promosRoute } from "./promos/promos.route.js";
import { statusRoute } from "./status/status.route.js";
import { loyaltyRoute } from "./loyalty/loyalty.route.js";
import { reviewsRoute } from "./reviews/reviews.route.js";
import { referralsRoute } from "./referrals/referrals.route.js";
import { aiSettingsRoute } from "./routes/ai-settings.route.js";
import { aiTestRoute } from "./routes/ai-test.route.js";
import { authRoute, requireAuth } from "./routes/auth.route.js";
import { billingRoute } from "./routes/billing.route.js";
import { chariowWebhookRoute } from "./routes/chariow-webhook.route.js";
import { conversationsRoute } from "./routes/conversations.route.js";
import { healthRoute } from "./routes/health.route.js";
import { organizationsRoute } from "./routes/organizations.route.js";
import { ordersRoute } from "./orders/orders.route.js";
import { productsRoute } from "./products/products.route.js";
import { routingRoute } from "./lead-routing/lead-routing.route.js";
import { whatsappRoute } from "./routes/whatsapp.route.js";
import { AppError } from "./shared/errors.js";
import { isAllowedForRole } from "./shared/permissions.js";
import { isPublicRoute } from "./shared/public-route.js";
import { isSitePath, registerSite, resolveSiteDirectory } from "./routes/dashboard.route.js";
import { restoreWhatsAppConnections } from "./whatsapp/whatsapp.registry.js";

/** Retire la partie « ?t=… » (jeton de lien de média) d'une adresse avant de l'écrire dans les journaux. */
export function redactUrl(url: string | undefined) {
  return url?.replace(/([?&](?:t|token|key|secret)=)[^&]*/gi, "$1[masqué]");
}

export async function buildServer(options: { restoreConnections?: boolean; dashboardDir?: string } = {}) {
  const siteRoot = resolveSiteDirectory(options.dashboardDir ?? env.DASHBOARD_DIR);
  const app = Fastify({
    bodyLimit: 5 * 1024 * 1024,
    // L'adresse du client est lue dans X-Forwarded-For en ne faisant confiance qu'aux proxys de l'hébergeur (TRUST_PROXY_HOPS), jamais à ce que le client écrit.
    trustProxy: (_address: string, hop: number) => hop < env.TRUST_PROXY_HOPS,
    logger:
      env.NODE_ENV === "test"
        ? false
        : env.NODE_ENV === "development"
          ? { transport: { target: "pino-pretty" } }
          : {
              // Les liens de photos portent un jeton temporaire dans l'adresse : on ne le garde pas dans les journaux.
              serializers: {
                req(request: FastifyRequest) {
                  return { method: request.method, url: redactUrl(request.url) ?? "", host: request.host, remoteAddress: request.ip };
                },
              },
            },
  });

  app.addContentTypeParser(/^image\/(jpeg|png|webp)$/, { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.addContentTypeParser("application/pdf", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.addContentTypeParser(
    ["application/json", "application/x-www-form-urlencoded"],
    { parseAs: "buffer" },
    (request, body, done) => {
      if (!Buffer.isBuffer(body)) {
        done(null, {});
        return;
      }

      const rawText = body.toString("utf8");
      if (request.headers["content-type"]?.includes("application/json")) {
        (request as FastifyRequest & { rawBody?: Buffer }).rawBody = Buffer.from(body);
      }
      const rawBody = rawText.trim();
      if (rawBody === "") {
        done(null, {});
        return;
      }

      try {
        if (request.headers["content-type"]?.includes("application/x-www-form-urlencoded")) {
          done(null, Object.fromEntries(new URLSearchParams(rawBody)));
          return;
        }

        const parsed = JSON.parse(rawBody);
        done(null, parsed);
      } catch (error) {
        const fallback = rawBody.startsWith('"') && rawBody.endsWith('"') ? rawBody.slice(1, -1) : rawBody;

        if (fallback !== rawBody) {
          try {
            done(null, JSON.parse(fallback));
            return;
          } catch {
            // fall through to a controlled 400 from the route validation layer
          }
        }

        done(null, rawBody);
      }
    },
  );

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    const allowedOrigins = env.CORS_ALLOWED_ORIGINS.split(",").map((value) => value.trim()).filter(Boolean);

    if (origin && allowedOrigins.includes(origin)) {
      reply.header("Access-Control-Allow-Origin", origin);
      reply.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
      reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }

    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Content-Type-Options", "nosniff");
    // Pages du site : « Continuer avec Google » a besoin de l'origine de la page, et la position de la boutique se
    // règle depuis le tableau de bord. L'API garde les règles les plus strictes.
    const sitePage = siteRoot !== null && isSitePath(request.method, request.url);
    reply.header("Referrer-Policy", sitePage ? "strict-origin-when-cross-origin" : "no-referrer");
    reply.header("Permissions-Policy", sitePage ? "geolocation=(self), microphone=(), camera=()" : "geolocation=(), microphone=(), camera=()");

    if (request.method === "OPTIONS") {
      reply.code(204).send();
      return;
    }

    if (isPublicRoute(request.url) || sitePage) {
      return;
    }

    const session = await requireAuth(request.headers.authorization);
    if (!session) {
      reply.code(401).send({ message: "Non autorisé." });
      return;
    }

    if (session.role && !isAllowedForRole(session.role, request.method, request.url)) {
      reply.code(403).send({ message: "Cette action est réservée au propriétaire de l'entreprise." });
      return;
    }

    const organizationMatch = /^\/organizations\/([^/?]+)/.exec(request.url);
    if (organizationMatch && session.organizationId !== organizationMatch[1]) {
      reply.code(403).send({ message: "Accès interdit à cette entreprise." });
      return;
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
      });
      return;
    }

    app.log.error(error);
    reply.status(500).send({
      error: "INTERNAL_ERROR",
      message: "Une erreur inattendue est survenue.",
    });
  });

  await app.register(healthRoute, { landingPage: siteRoot !== null });
  await app.register(adminRoute);
  await app.register(landingViewsRoute);
  await app.register(authRoute);
  await app.register(organizationsRoute);
  await app.register(productsRoute);
  await app.register(appointmentsRoute);
  await app.register(ordersRoute);
  await app.register(configAssistantRoute);
  await app.register(supportAssistantRoute);
  await app.register(aiSettingsRoute);
  await app.register(aiTestRoute);
  await app.register(onboardingRoute);
  await app.register(aiCorrectionsRoute);
  await app.register(statsRoute);
  await app.register(broadcastsRoute);
  await app.register(teamRoute);
  await app.register(pushRoute);
  await app.register(ignoredContactsRoute);
  await app.register(ownerControlRoute);
  await app.register(creditsRoute);
  await app.register(shopRoute);
  await app.register(promosRoute);
  await app.register(statusRoute);
  await app.register(loyaltyRoute);
  await app.register(reviewsRoute);
  await app.register(referralsRoute);
  await app.register(billingRoute);
  await app.register(chariowWebhookRoute);
  await app.register(routingRoute);
  await app.register(whatsappRoute);
  await app.register(conversationsRoute);
  if (siteRoot) {
    await registerSite(app, siteRoot);
    app.log.info(`🖥️  Site et tableau de bord servis depuis ${siteRoot}`);
  }

  if (options.restoreConnections !== false) {
    try {
      await restoreWhatsAppConnections();
    } catch (error) {
      app.log.error(error, "Restauration WhatsApp ignorée au démarrage");
    }
  }

  return app;
}

