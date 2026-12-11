import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ValidationError } from "../shared/errors.js";
import {
  STATUS_LIMITS,
  cancelStatusPost,
  countStatusPostsToday,
  getStatusSettings,
  listStatusPosts,
  postStatusNow,
  updateStatusSettings,
} from "./status.service.js";

const settingsSchema = z
  .object({ enabled: z.boolean().optional(), newProducts: z.boolean().optional(), promos: z.boolean().optional() })
  .refine((input) => Object.keys(input).length > 0, "Aucune modification fournie.");
const postSchema = z.object({
  text: z.string().trim().max(STATUS_LIMITS.textMax, `${STATUS_LIMITS.textMax} caractères au maximum.`).nullish(),
  productId: z.string().uuid().nullish(),
});

/** Statut WhatsApp : réglages, publications prévues et passées, publication à la demande (administrateurs). */
export async function statusRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/whatsapp-status", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const [settings, posts, postedToday] = await Promise.all([getStatusSettings(orgId), listStatusPosts(orgId), countStatusPostsToday(orgId, new Date())]);
    return { settings, posts, postedToday, limits: { perDay: STATUS_LIMITS.perDay, audience: STATUS_LIMITS.audience, textMax: STATUS_LIMITS.textMax } };
  });

  app.put("/organizations/:orgId/whatsapp-status/settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Réglage invalide.");
    return { settings: await updateStatusSettings(orgId, parsed.data) };
  });

  app.post("/organizations/:orgId/whatsapp-status/posts", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = postSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Statut invalide.");
    return { post: await postStatusNow(orgId, parsed.data) };
  });

  app.delete("/organizations/:orgId/whatsapp-status/posts/:postId", async (request) => {
    const { orgId, postId } = request.params as { orgId: string; postId: string };
    await cancelStatusPost(orgId, postId);
    return { ok: true };
  });
}
