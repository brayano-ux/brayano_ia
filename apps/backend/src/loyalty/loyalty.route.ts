import type { FastifyInstance } from "fastify";
import { getLoyaltySettings, redeemReward, updateLoyaltySettings } from "./loyalty.service.js";

export async function loyaltyRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/loyalty", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { settings: await getLoyaltySettings(orgId) };
  });

  app.put("/organizations/:orgId/loyalty", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { settings: await updateLoyaltySettings(orgId, request.body) };
  });

  /** Le cadeau de fidélité du client a été appliqué à cette commande. */
  app.post("/organizations/:orgId/orders/:orderId/loyalty-reward", async (request) => {
    const { orgId, orderId } = request.params as { orgId: string; orderId: string };
    return { loyalty: await redeemReward(orgId, orderId) };
  });
}
