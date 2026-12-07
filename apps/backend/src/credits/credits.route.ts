import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isValidDay } from "../owner-control/notices.js";
import { requireAuth } from "../routes/auth.route.js";
import { ValidationError } from "../shared/errors.js";
import { CREDIT_LANGUAGES, MAX_CREDIT_AMOUNT } from "./credit-rules.js";
import {
  addCreditEntry,
  createCreditCustomer,
  creditReminderPreview,
  deleteCreditCustomer,
  dismissPaymentClaim,
  getCreditCustomer,
  listCredits,
  recordManualReminder,
  REMINDER_LIMITS,
  updateCreditCustomer,
  updateCreditSettings,
  voidCreditEntry,
} from "./credits.service.js";

const day = z.string().trim().refine(isValidDay, "Date invalide.");
const name = z.string().trim().min(1, "Écrivez le nom du client.").max(60, "Nom trop long (60 caractères au plus).");
const phone = z.string().trim().max(30).nullable();

const listQuery = z.object({
  filter: z.enum(["owing", "all", "to_call", "claimed"]).optional(),
  search: z.string().trim().max(60).optional(),
});

const customerSchema = z.object({
  name,
  phone: phone.optional(),
  language: z.enum(CREDIT_LANGUAGES).optional(),
}).strict();

const customerPatchSchema = z.object({
  name: name.optional(),
  phone: phone.optional(),
  language: z.enum(CREDIT_LANGUAGES).optional(),
  remindersPaused: z.boolean().optional(),
  dueOn: day.nullable().optional(),
}).strict();

const entrySchema = z.object({
  kind: z.enum(["DEBT", "PAYMENT"]),
  amount: z.number().int("Montant en FCFA, sans centimes.").min(1, "Montant invalide.").max(MAX_CREDIT_AMOUNT, "Montant trop élevé."),
  label: z.string().trim().max(120).nullish(),
  dueOn: day.nullish(),
}).strict();

const settingsSchema = z.object({
  remindersEnabled: z.boolean().optional(),
  firstReminderAfterDays: z.number().int().min(REMINDER_LIMITS.firstReminderAfterDays.min).max(REMINDER_LIMITS.firstReminderAfterDays.max).optional(),
  repeatEveryDays: z.number().int().min(REMINDER_LIMITS.repeatEveryDays.min, "Laissez au moins 2 jours entre deux rappels.").max(REMINDER_LIMITS.repeatEveryDays.max).optional(),
  maxReminders: z.number().int().min(REMINDER_LIMITS.maxReminders.min).max(REMINDER_LIMITS.maxReminders.max).optional(),
  skipSundays: z.boolean().optional(),
}).strict();

const reminderSentSchema = z.object({ number: z.number().int().min(1).max(20) }).strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Requête invalide.");
  return parsed.data;
}

/** Cahier de crédit : qui doit combien, lignes du cahier, rappels de paiement. */
export async function creditsRoute(app: FastifyInstance) {
  app.get("/organizations/:orgId/credits", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const query = parse(listQuery, request.query);
    return listCredits(orgId, query);
  });

  app.put("/organizations/:orgId/credits/settings", async (request) => {
    const { orgId } = request.params as { orgId: string };
    return updateCreditSettings(orgId, parse(settingsSchema, request.body));
  });

  app.post("/organizations/:orgId/credits/customers", async (request) => {
    const { orgId } = request.params as { orgId: string };
    const customer = await createCreditCustomer(orgId, parse(customerSchema, request.body));
    return getCreditCustomer(orgId, customer.id);
  });

  app.get("/organizations/:orgId/credits/customers/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    return getCreditCustomer(orgId, id);
  });

  app.put("/organizations/:orgId/credits/customers/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await updateCreditCustomer(orgId, id, parse(customerPatchSchema, request.body));
    return getCreditCustomer(orgId, id);
  });

  app.delete("/organizations/:orgId/credits/customers/:id", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await deleteCreditCustomer(orgId, id);
    return { deleted: true };
  });

  app.post("/organizations/:orgId/credits/customers/:id/entries", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    const input = parse(entrySchema, request.body);
    // Plusieurs personnes tiennent le cahier : on garde qui a écrit la ligne.
    const session = await requireAuth(request.headers.authorization);
    await addCreditEntry(orgId, id, input, { source: "DASHBOARD", userId: session?.userId ?? null, name: session?.name ?? session?.email ?? null });
    return getCreditCustomer(orgId, id);
  });

  app.post("/organizations/:orgId/credits/entries/:entryId/void", async (request) => {
    const { orgId, entryId } = request.params as { orgId: string; entryId: string };
    const { customer } = await voidCreditEntry(orgId, entryId);
    return getCreditCustomer(orgId, customer.id);
  });

  app.post("/organizations/:orgId/credits/customers/:id/claim/dismiss", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    await dismissPaymentClaim(orgId, id);
    return getCreditCustomer(orgId, id);
  });

  app.get("/organizations/:orgId/credits/customers/:id/reminder-preview", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    return creditReminderPreview(orgId, id);
  });

  app.post("/organizations/:orgId/credits/customers/:id/reminder-sent", async (request) => {
    const { orgId, id } = request.params as { orgId: string; id: string };
    const { number } = parse(reminderSentSchema, request.body);
    return recordManualReminder(orgId, id, number);
  });
}
