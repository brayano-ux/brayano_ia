import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "./auth.route.js";
import { evaluateRateLimit } from "../auth/rate-limit.js";
import { ValidationError } from "../shared/errors.js";
import { getPushState, PUSH_CATEGORIES, removeSubscription, saveSubscription, sendTestPush, updatePreferences, type PushRole } from "../notifications/push.service.js";

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(2000).refine((value) => value.startsWith("https://"), "Adresse de notification invalide."),
  keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
});

const preferencesSchema = z.object(Object.fromEntries(PUSH_CATEGORIES.map(({ key }) => [key, z.boolean().optional()]))).strict();

/** Notifications sur le téléphone de la personne connectée (propriétaire ou employé). */
export async function pushRoute(app: FastifyInstance) {
  const sessionOf = async (authorization: string | undefined) => {
    const session = await requireAuth(authorization);
    if (!session) throw new ValidationError("Session expirée.");
    return { userId: session.userId, organizationId: session.organizationId, role: (session.role ?? "ADMIN") as PushRole };
  };

  app.get("/push", async (request) => {
    const session = await sessionOf(request.headers.authorization);
    return getPushState(session.userId, session.role);
  });

  app.post("/push/subscriptions", async (request) => {
    const session = await sessionOf(request.headers.authorization);
    const parsed = subscriptionSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message);
    const userAgent = String(request.headers["user-agent"] ?? "").slice(0, 300) || null;
    await saveSubscription({ userId: session.userId, organizationId: session.organizationId, endpoint: parsed.data.endpoint, p256dh: parsed.data.keys.p256dh, auth: parsed.data.keys.auth, userAgent });
    return getPushState(session.userId, session.role);
  });

  app.delete("/push/subscriptions", async (request) => {
    const session = await sessionOf(request.headers.authorization);
    const parsed = z.object({ endpoint: z.string().max(2000) }).safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Adresse de notification manquante.");
    await removeSubscription(session.userId, parsed.data.endpoint);
    return getPushState(session.userId, session.role);
  });

  app.put("/push/preferences", async (request) => {
    const session = await sessionOf(request.headers.authorization);
    const parsed = preferencesSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Réglage de notification inconnu.");
    return updatePreferences(session.userId, session.role, parsed.data);
  });

  app.post("/push/test", async (request, reply) => {
    const session = await sessionOf(request.headers.authorization);
    if (!evaluateRateLimit(`push-test:${session.userId}`, 5, 60_000)) {
      reply.code(429);
      return { message: "Patientez une minute avant un nouvel essai." };
    }
    return { delivered: await sendTestPush(session.userId) };
  });
}
