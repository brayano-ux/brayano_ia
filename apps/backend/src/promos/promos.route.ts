import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ValidationError } from "../shared/errors.js";
import { createPromoCode, deletePromoCode, listPromoCodes, updatePromoCode } from "./promos.service.js";

const day = z.string().trim().max(10).nullish();
const createSchema = z.object({
  code: z.string().trim().min(1, "Écrivez le code (ex. NOEL10).").max(40),
  percentOff: z.number().int().nullish(),
  amountOff: z.number().int().nullish(),
  minTotal: z.number().int().nullish(),
  endsOn: day,
  maxUses: z.number().int().nullish(),
  oncePerCustomer: z.boolean().optional(),
});
const updateSchema = z.object({ active: z.boolean().optional(), endsOn: day }).refine((input) => Object.keys(input).length > 0, "Aucune modification fournie.");

export async function promosRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/promo-codes", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return { promoCodes: await listPromoCodes(orgId) };
  });

  app.post("/organizations/:orgId/promo-codes", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Code invalide.");
    return { promoCode: await createPromoCode(orgId, parsed.data) };
  });

  app.put("/organizations/:orgId/promo-codes/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Modification invalide.");
    return { promoCode: await updatePromoCode(orgId, id, parsed.data) };
  });

  app.delete("/organizations/:orgId/promo-codes/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await deletePromoCode(orgId, id);
    return { ok: true };
  });
}
