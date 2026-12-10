import type { FastifyInstance } from "fastify";
import { getReferralOverview } from "./referrals.service.js";

export async function referralsRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/referral", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return getReferralOverview(orgId);
  });
}
