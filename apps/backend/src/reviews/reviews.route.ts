import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ValidationError } from "../shared/errors.js";
import { listReviews, setReviewHidden } from "./reviews.service.js";

export async function reviewsRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/reviews", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return listReviews(orgId);
  });

  /** Masquer un avis de la boutique (ou le réafficher). */
  app.put("/organizations/:orgId/reviews/:reviewId", async (request) => {
    const { orgId, reviewId } = request.params as { orgId: string; reviewId: string };
    const parsed = z.object({ hidden: z.boolean() }).safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Réglage invalide.");
    await setReviewHidden(orgId, reviewId, parsed.data.hidden);
    return { ok: true };
  });
}
