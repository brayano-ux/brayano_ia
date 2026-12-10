import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ValidationError } from "../shared/errors.js";
import { createCourier, listCouriers, removeCourier } from "./delivery.service.js";
import { getOrderSettings, listOrders, orderStatusSchema, paymentStatusSchema, updateOrderPayment, updateOrderSettings, updateOrderStatus } from "./orders.service.js";

export async function ordersRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/orders/settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { settings: await getOrderSettings(orgId) };
  });

  app.put("/organizations/:orgId/orders/settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = z.object({ enabled: z.boolean().optional(), customerUpdates: z.boolean().optional(), reviewRequests: z.boolean().optional() }).safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Réglage invalide.");
    return { settings: await updateOrderSettings(orgId, parsed.data) };
  });

  app.get("/organizations/:orgId/orders", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = z.object({ status: orderStatusSchema.optional(), payment: paymentStatusSchema.optional() }).safeParse(request.query ?? {});
    if (!parsed.success) throw new ValidationError("Filtre invalide.");
    return { orders: await listOrders(orgId, { status: parsed.data.status, payment: parsed.data.payment }) };
  });

  app.put("/organizations/:orgId/orders/:orderId", async (request) => {
    const { orgId, orderId } = request.params as { orgId: string; orderId: string };
    const parsed = z.object({ status: orderStatusSchema, courierId: z.string().min(1).max(80).nullish() }).safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Statut invalide.");
    return updateOrderStatus(orgId, orderId, parsed.data.status, parsed.data.courierId);
  });

  app.get("/organizations/:orgId/couriers", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { couriers: await listCouriers(orgId) };
  });

  app.post("/organizations/:orgId/couriers", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { courier: await createCourier(orgId, request.body) };
  });

  app.delete("/organizations/:orgId/couriers/:courierId", async (request) => {
    const { orgId, courierId } = request.params as { orgId: string; courierId: string };
    await removeCourier(orgId, courierId);
    return { ok: true };
  });

  app.put("/organizations/:orgId/orders/:orderId/payment", async (request) => {
    const { orgId, orderId } = request.params as { orgId: string; orderId: string };
    const parsed = z
      .object({ paymentStatus: paymentStatusSchema, paymentMethod: z.string().trim().max(40).optional(), paymentNote: z.string().trim().max(200).optional() })
      .safeParse(request.body);
    if (!parsed.success) throw new ValidationError("Paiement invalide.");
    return { order: await updateOrderPayment(orgId, orderId, parsed.data) };
  });
}
