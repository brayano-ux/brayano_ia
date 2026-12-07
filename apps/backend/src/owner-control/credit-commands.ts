import { z } from "zod";
import { getOrganizationFeatures } from "../billing/subscription.service.js";
import { normalizeName, parseAmount } from "../credits/credit-rules.js";
import {
  addCreditEntry,
  type CreditActor,
  createCreditCustomer,
  getCreditSettings,
  type OwnerCustomerCandidate,
  resolveOwnerCustomer,
  topDebtors,
  updateCreditCustomer,
  updateCreditSettings,
  voidCreditEntry,
} from "../credits/credits.service.js";
import { prisma } from "../database/client.js";
import { formatAmount } from "../orders/order-logic.js";
import { formatWhatsAppNumber, normalizeWhatsAppNumber } from "../shared/phone.js";
import { isValidDay } from "./notices.js";

/**
 * Cahier de crédit tenu par WhatsApp : « Paul doit 12 000 », « Paul a payé 5 000 », « qui me doit ? ».
 * L'IA ne fait que lire le nom et le montant dictés ; le serveur retrouve le client, vérifie et écrit.
 */

const amount = z.union([z.number(), z.string().trim().min(1).max(40)]);
const customerName = z.string().trim().min(1).max(60);

export const creditActionSchemas = [
  z.object({
    type: z.literal("add_debt"),
    customer: customerName,
    amount,
    phone: z.string().trim().max(30).nullish(),
    dueOn: z.string().trim().nullish(),
    label: z.string().trim().max(120).nullish(),
  }),
  z.object({ type: z.literal("add_payment"), customer: customerName, amount }),
  z.object({ type: z.literal("list_debts") }),
  z.object({ type: z.literal("set_debt_reminders"), customer: customerName.nullish(), enabled: z.boolean() }),
] as const;

export type CreditAction =
  | z.infer<(typeof creditActionSchemas)[0]>
  | z.infer<(typeof creditActionSchemas)[1]>
  | z.infer<(typeof creditActionSchemas)[2]>
  | z.infer<(typeof creditActionSchemas)[3]>;

export const CREDIT_ACTION_TYPES = new Set(["add_debt", "add_payment", "list_debts", "set_debt_reminders"]);

export const CREDIT_PROMPT = `- {"type":"add_debt","customer":"Paul","amount":"12000","phone":null,"dueOn":null,"label":null} : CAHIER DE CRÉDIT, un client achète à crédit (« Paul doit 12 000 », « mets 5000 sur le compte de Awa »). "customer" = le nom tel que dit par le propriétaire ; "phone" = son numéro s'il le donne ; "dueOn" = date promise (AAAA-MM-JJ) si elle est dite ; "label" = ce qui a été pris, s'il le dit.
- {"type":"add_payment","customer":"Paul","amount":"5000"} : un client rembourse (« Paul a payé 5000 », « Awa a tout réglé » : dans ce cas amount = "tout").
- {"type":"list_debts"} : « qui me doit ? », « liste des crédits ».
- {"type":"set_debt_reminders","customer":"Paul","enabled":false} : arrêter (false) ou reprendre (true) les rappels de paiement d'un client ; "customer" null = pour toute l'entreprise.`;

// ------------------------------------------------------------------ état court par discussion

/** « annule » ne défait que la dernière ligne écrite DANS CETTE discussion, peu après. */
const UNDO_TTL_MS = 30 * 60_000;
const CHOICE_TTL_MS = 15 * 60_000;
const lastCreditWrite = new Map<string, { entryId: string; at: number }>();
const pendingChoices = new Map<string, { action: Extract<CreditAction, { type: "add_debt" | "add_payment" | "set_debt_reminders" }>; candidates: OwnerCustomerCandidate[]; at: number }>();

export function resetCreditCommandStateForTests() {
  lastCreditWrite.clear();
  pendingChoices.clear();
}

/** Un message qui part vers l'interpréteur rend « annule » inopérant : il viserait autre chose. */
export function forgetCreditUndo(key: string) {
  lastCreditWrite.delete(key);
}

const SPOKEN_NUMBERS: Record<string, number> = {
  un: 1, une: 1, premier: 1, premiere: 1, first: 1, one: 1,
  deux: 2, deuxieme: 2, second: 2, seconde: 2, two: 2,
  trois: 3, troisieme: 3, third: 3, three: 3,
  quatre: 4, quatrieme: 4, four: 4,
  cinq: 5, cinquieme: 5, five: 5,
  six: 6, sixieme: 6,
  sept: 7, septieme: 7,
  huit: 8, huitieme: 8,
  neuf: 9, neuvieme: 9,
};

/** « 2 », « n°2 », « le 2 », « Deux. », « le premier » → numéro choisi ; null si ce n'est pas un choix. */
export function readChoiceNumber(text: string): number | null {
  const words = normalizeName(text).split(" ").filter((word) => word && !["le", "la", "c", "est", "n", "no", "numero", "choix", "the", "number"].includes(word));
  if (words.length !== 1) return null;
  const word = words[0]!;
  if (/^\d{1,2}$/.test(word)) return Number(word);
  return SPOKEN_NUMBERS[word] ?? null;
}

const UNDO_WORDS = new Set(["annule", "annuler", "annulez", "annule ca", "annule la", "c est une erreur", "erreur", "undo", "cancel"]);
export function isUndoRequest(text: string): boolean {
  return UNDO_WORDS.has(normalizeName(text));
}

// ------------------------------------------------------------------ exécution

function readAmount(raw: string | number, balance: number | null): number | null {
  if (typeof raw === "number") return Number.isInteger(raw) && raw > 0 ? raw : null;
  if (balance !== null && /^(?:tout|totalit[ée]|all|everything|tout le reste|le reste)$/i.test(raw.trim())) return balance > 0 ? balance : null;
  return parseAmount(raw);
}

function choiceList(candidates: OwnerCustomerCandidate[]): string {
  return candidates.map((candidate, index) => `${index + 1}. *${candidate.name}*${candidate.phone ? ` (…${candidate.phone.slice(-4)})` : ""}${candidate.balance > 0 ? ` — doit ${formatAmount(candidate.balance)}` : ""}`).join("\n");
}

async function remindersHint(organizationId: string): Promise<string | null> {
  const [settings, features] = await Promise.all([getCreditSettings(organizationId), getOrganizationFeatures(organizationId)]);
  if (!features.followUps) return "ℹ️ Les rappels automatiques ne sont pas inclus dans votre forfait : vous pouvez envoyer les rappels vous-même depuis la page « Crédits ».";
  if (!settings.remindersEnabled) return "ℹ️ Les rappels automatiques sont désactivés : écrivez « active les rappels » ou allez dans la page « Crédits ».";
  return null;
}

interface CreditCommandContext {
  organizationId: string;
  key: string;
  actor: CreditActor;
  now: Date;
}

async function writeEntry(context: CreditCommandContext, customer: OwnerCustomerCandidate, action: Extract<CreditAction, { type: "add_debt" | "add_payment" }>): Promise<string> {
  const value = readAmount(action.amount, action.type === "add_payment" ? customer.balance : null);
  if (!value) return `❓ Je n'ai pas compris le montant pour *${customer.name}*. Écrivez par exemple « ${customer.name} ${action.type === "add_debt" ? "doit" : "a payé"} 5000 ».`;
  try {
    const dueOn = action.type === "add_debt" && action.dueOn && isValidDay(action.dueOn) ? action.dueOn : null;
    const { entry, customer: updated } = await addCreditEntry(
      context.organizationId,
      customer.id,
      action.type === "add_debt" ? { kind: "DEBT", amount: value, label: action.label ?? null, dueOn } : { kind: "PAYMENT", amount: value },
      context.actor,
      context.now,
    );
    lastCreditWrite.set(context.key, { entryId: entry.id, at: context.now.getTime() });
    const undo = "Écrivez « annule » si c'est une erreur.";
    if (action.type === "add_debt") return `✅ *${updated.name}* : +${formatAmount(value)} → doit *${formatAmount(updated.balance)}*. ${undo}`;
    return updated.balance > 0
      ? `✅ *${updated.name}* : paiement de ${formatAmount(value)} → doit encore *${formatAmount(updated.balance)}*. ${undo}`
      : `✅ *${updated.name}* : paiement de ${formatAmount(value)} → *ne doit plus rien* 🎉. ${undo}`;
  } catch (error) {
    return `⚠️ ${(error as Error).message}`;
  }
}

async function applyToCustomer(context: CreditCommandContext, customer: OwnerCustomerCandidate, action: Extract<CreditAction, { type: "add_debt" | "add_payment" | "set_debt_reminders" }>): Promise<string> {
  if (action.type === "set_debt_reminders") {
    await updateCreditCustomer(context.organizationId, customer.id, { remindersPaused: !action.enabled });
    if (!action.enabled) return `⏸️ Plus de rappel automatique pour *${customer.name}*.`;
    const hint = await remindersHint(context.organizationId);
    return [`▶️ Rappels de paiement repris pour *${customer.name}*.`, hint].filter(Boolean).join("\n");
  }
  return writeEntry(context, customer, action);
}

async function createAndWrite(context: CreditCommandContext, action: Extract<CreditAction, { type: "add_debt" }>): Promise<string> {
  let phone: string | null = null;
  if (action.phone) {
    phone = normalizeWhatsAppNumber(action.phone);
    if (!phone) return `❓ Le numéro « ${action.phone} » ne semble pas valide. Redonnez-le, par exemple « ${action.customer} 690112233 doit 5000 ».`;
  }
  const value = readAmount(action.amount, null);
  if (!value) return `❓ Je n'ai pas compris le montant pour *${action.customer}*. Écrivez par exemple « ${action.customer} doit 5000 ».`;
  let created;
  try {
    created = await createCreditCustomer(context.organizationId, { name: action.customer, phone });
  } catch (error) {
    return `⚠️ ${(error as Error).message}`;
  }
  const result = await writeEntry(context, { id: created.id, name: created.name, phone: created.phone, balance: 0 }, action);
  // Le numéro complet est répété : une erreur de dictée se voit tout de suite.
  const intro = `🆕 Nouveau client dans le cahier : *${created.name}*${created.phone ? ` (${formatWhatsAppNumber(created.phone)})` : ""}`;
  const noPhone = created.phone ? null : "📵 Sans numéro, pas de rappel automatique. Donnez-le-moi (« le numéro de Paul est 690… ») ou ajoutez-le dans « Crédits ».";
  return [intro, result, noPhone, created.phone ? await remindersHint(context.organizationId) : null].filter(Boolean).join("\n");
}

export async function executeCreditAction(context: CreditCommandContext, action: CreditAction): Promise<string> {
  const { organizationId } = context;
  switch (action.type) {
    case "list_debts": {
      const { rows, total, count } = await topDebtors(organizationId);
      if (!count) return "💰 Personne ne vous doit d'argent dans le cahier de crédit.";
      const lines = rows.map((row) => `• *${row.name}* : ${formatAmount(row.balance)}${row.maxReachedAt ? " 📞 à appeler" : ""}${row.paymentClaimedAt ? " 💬 dit avoir payé" : ""}`);
      return `💰 *${count} client${count > 1 ? "s" : ""} vous ${count > 1 ? "doivent" : "doit"} ${formatAmount(total)}*\n${lines.join("\n")}${count > rows.length ? `\n… et ${count - rows.length} autre${count - rows.length > 1 ? "s" : ""} dans la page « Crédits ».` : ""}`;
    }
    case "set_debt_reminders": {
      if (!action.customer) {
        try {
          await updateCreditSettings(organizationId, { remindersEnabled: action.enabled });
        } catch (error) {
          return `⚠️ ${(error as Error).message}`;
        }
        return action.enabled
          ? "▶️ Rappels de paiement automatiques activés : votre agent relancera poliment les clients qui vous doivent, aux heures d'ouverture."
          : "⏸️ Rappels de paiement automatiques arrêtés pour tous les clients.";
      }
      return resolveThen(context, action.customer, action);
    }
    case "add_payment":
      return resolveThen(context, action.customer, action);
    case "add_debt": {
      const resolution = await resolveOwnerCustomer(organizationId, action.customer);
      // Un numéro donné qui ne correspond à aucune fiche : c'est un nouveau client, même si un homonyme existe.
      if (resolution.kind === "none") return createAndWrite(context, action);
      if (resolution.kind === "one") {
        const phone = action.phone ? normalizeWhatsAppNumber(action.phone) : null;
        if (phone && resolution.customer.phone && resolution.customer.phone !== phone) return createAndWrite(context, action);
        return applyToCustomer(context, resolution.customer, action);
      }
      pendingChoices.set(context.key, { action, candidates: resolution.candidates, at: context.now.getTime() });
      return `❓ Plusieurs clients correspondent à « ${action.customer} » :\n${choiceList(resolution.candidates)}\nRépondez par le numéro, ou « nouveau » pour créer un autre client.`;
    }
  }
}

async function resolveThen(context: CreditCommandContext, name: string, action: Extract<CreditAction, { type: "add_payment" | "set_debt_reminders" }>): Promise<string> {
  const resolution = await resolveOwnerCustomer(context.organizationId, name);
  if (resolution.kind === "none") return `❓ Je ne trouve pas « ${name} » dans le cahier de crédit. Écrivez « qui me doit ? » pour voir la liste.`;
  if (resolution.kind === "one") return applyToCustomer(context, resolution.customer, action);
  pendingChoices.set(context.key, { action, candidates: resolution.candidates, at: context.now.getTime() });
  return `❓ Plusieurs clients correspondent à « ${name} » :\n${choiceList(resolution.candidates)}\nRépondez par le numéro.`;
}

/**
 * Réponses courtes traitées sans l'IA : le numéro d'un choix en attente, « nouveau », « annule ».
 * Renvoie null si le message n'en fait pas partie (il part alors vers l'interpréteur).
 */
export async function handleCreditShortcut(context: CreditCommandContext, text: string): Promise<string | null> {
  const pending = pendingChoices.get(context.key);
  const fresh = pending && context.now.getTime() - pending.at <= CHOICE_TTL_MS ? pending : null;
  if (pending && !fresh) pendingChoices.delete(context.key);

  if (isUndoRequest(text)) {
    if (fresh) {
      pendingChoices.delete(context.key);
      return "👍 D'accord, j'oublie cette demande.";
    }
    const last = lastCreditWrite.get(context.key);
    if (!last || context.now.getTime() - last.at > UNDO_TTL_MS) return null;
    lastCreditWrite.delete(context.key);
    try {
      const { entry, customer } = await voidCreditEntry(context.organizationId, last.entryId, context.now);
      return `↩️ Annulé : ${entry.kind === "DEBT" ? "dette" : "paiement"} de ${formatAmount(entry.amount)} pour *${customer.name}*. Il doit maintenant *${formatAmount(customer.balance)}*.`;
    } catch (error) {
      return `⚠️ ${(error as Error).message}`;
    }
  }

  if (!fresh) return null;
  if (fresh.action.type === "add_debt" && /^(?:nouveau|nouvelle|new|un autre|une autre|autre)$/i.test(normalizeName(text))) {
    pendingChoices.delete(context.key);
    return createAndWrite(context, fresh.action);
  }
  const choice = readChoiceNumber(text);
  if (choice === null) {
    pendingChoices.delete(context.key);
    return null;
  }
  const candidate = fresh.candidates[choice - 1];
  if (!candidate) return `❓ Choisissez un numéro entre 1 et ${fresh.candidates.length}.`;
  pendingChoices.delete(context.key);
  const current = await prisma.creditCustomer.findFirst({ where: { id: candidate.id, organizationId: context.organizationId }, select: { id: true, name: true, phone: true, balance: true } });
  if (!current) return "❓ Ce client n'est plus dans le cahier.";
  return applyToCustomer(context, current, fresh.action);
}
