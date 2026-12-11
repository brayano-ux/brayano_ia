import { z } from "zod";
import { getRawProviders } from "../ai/ai.factory.js";
import { extractJsonObject } from "../ai/ai-orchestrator.js";
import type { AIChatMessage, AIProvider } from "../ai/ai.types.js";
import { getOrCreateAiSettings } from "../ai/ai-settings.service.js";
import { createCorrection } from "../ai/corrections.service.js";
import { addDays } from "../appointments/availability.js";
import { prisma } from "../database/client.js";
import { selectCatalogForPrompt } from "../products/catalog-search.js";
import { setProductStock } from "../products/stock.service.js";
import { normalizePromoCode } from "../promos/promo-logic.js";
import { createPromoCode, describePromoForOwner, listPromoCodes } from "../promos/promos.service.js";
import { STATUS_LIMITS, postStatusNow, updateStatusSettings } from "../status/status.service.js";
import {
  CREDIT_ACTION_TYPES, CREDIT_PROMPT, type CreditAction, creditActionSchemas, executeCreditAction, forgetCreditUndo, handleCreditShortcut, resetCreditCommandStateForTests,
} from "./credit-commands.js";
import { APPOINTMENT_ACTION_TYPES, type AppointmentAction, appointmentActionSchemas, appointmentPrompt, executeAppointmentAction } from "./appointment-commands.js";
import { DELIVERY_ACTION_TYPES, DELIVERY_PROMPT, type DeliveryAction, deliveryActionSchemas, executeDeliveryAction } from "./delivery-commands.js";
import { addNotice, clearNotices, formatDay, isValidDay, listActiveNotices, localToday, removeNotice } from "./notices.js";
import { buildReportText, collectReport, questionsOf, readReportQuestions, rememberReportQuestions } from "./report.js";

/**
 * Le propriétaire pilote son agent en lui écrivant sur WhatsApp, avec ses mots ou par message vocal :
 * « rupture robe rouge », « la robe bleue passe à 15000 », « promo -20 % ce weekend », « combien j'ai vendu ? ».
 *
 * L'IA ne fait que COMPRENDRE la demande et la traduire en actions précises (JSON) ; c'est le serveur qui vérifie
 * chaque action (le produit existe-t-il dans CETTE entreprise ?) puis l'exécute et rédige la confirmation à partir
 * de ce qui a réellement changé. Une réponse de l'IA ne peut donc jamais annoncer un changement qui n'a pas eu lieu.
 */

const MAX_ACTIONS = 5;
const CANDIDATE_PRODUCTS = 40;
const MEMORY_TURNS = 6;
const MEMORY_TTL_MS = 30 * 60_000;

const productId = z.string().min(1).max(80);
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("set_stock"), productId, available: z.boolean() }),
  z.object({ type: z.literal("set_quantity"), productId, quantity: z.coerce.number().int().min(0).max(1_000_000), mode: z.enum(["set", "add"]).catch("set") }),
  z.object({ type: z.literal("stock_report") }),
  z.object({
    type: z.literal("create_promo"),
    code: z.string().trim().min(1).max(40),
    percentOff: z.coerce.number().int().nullish(),
    amountOff: z.coerce.number().int().nullish(),
    minTotal: z.coerce.number().int().nullish(),
    endsOn: z.string().trim().nullish(),
    maxUses: z.coerce.number().int().nullish(),
    oncePerCustomer: z.boolean().nullish(),
  }),
  z.object({ type: z.literal("end_promo"), code: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal("list_promos") }),
  z.object({ type: z.literal("post_status"), text: z.string().trim().max(700).nullish(), productId: productId.nullish() }),
  z.object({ type: z.literal("set_auto_status"), enabled: z.boolean() }),
  z.object({ type: z.literal("set_price"), productId, price: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal("add_notice"), text: z.string().trim().min(1).max(400), endsOn: z.string().trim().nullish() }),
  z.object({ type: z.literal("remove_notice"), noticeId: z.string().min(1).max(80) }),
  z.object({ type: z.literal("clear_notices") }),
  z.object({ type: z.literal("list_notices") }),
  z.object({ type: z.literal("report"), days: z.union([z.literal(1), z.literal(7), z.literal(30)]).catch(1) }),
  z.object({ type: z.literal("list_orders") }),
  z.object({ type: z.literal("set_agent"), enabled: z.boolean() }),
  z.object({ type: z.literal("teach"), questionNumber: z.number().int().positive().nullish(), question: z.string().trim().max(300).nullish(), answer: z.string().trim().min(1).max(1000) }),
  z.object({ type: z.literal("help") }),
  ...creditActionSchemas,
  ...appointmentActionSchemas,
  ...deliveryActionSchemas,
]);
export type OwnerAction = z.infer<typeof actionSchema>;

const interpretationSchema = z.object({
  actions: z.array(z.unknown()).max(20).catch([]),
  message: z.string().trim().max(800).nullish(),
});

export interface Interpretation {
  actions: OwnerAction[];
  message: string | null;
}

/** Lit la réponse du modèle ; les actions mal formées sont ignorées une par une (les autres restent valables). */
export function parseInterpretation(rawText: string): Interpretation | null {
  try {
    const parsed = interpretationSchema.safeParse(JSON.parse(extractJsonObject(rawText)));
    if (!parsed.success) return null;
    const actions = parsed.data.actions
      .map((action) => actionSchema.safeParse(action))
      .flatMap((result) => (result.success ? [result.data] : []))
      .slice(0, MAX_ACTIONS);
    return { actions, message: parsed.data.message?.trim() || null };
  } catch {
    return null;
  }
}

export const HELP_TEXT = `🤖 *Pilotez votre agent par WhatsApp*
Écrivez (ou dites en vocal) ce que vous voulez, avec vos mots. Par exemple :

📦 « rupture robe rouge » · « la robe rouge est revenue »
🔢 « il me reste 10 robes rouges » · « j'ai reçu 20 sacs » · « mon stock »
💰 « la robe bleue passe à 15000 »
📢 « promo -20 % sur tout ce weekend » · « on est fermé lundi »
🎁 « crée le code NOEL10 à -10 % jusqu'au 31 décembre » · « mes codes promo » · « arrête le code NOEL10 »
📣 « mets la robe rouge en statut » · « publie sur mon statut : arrivage demain » · « active le statut automatique »
🗑️ « retire la promo » · « quelles annonces sont en cours ? »
📊 « combien j'ai vendu aujourd'hui ? » · « bilan de la semaine »
🛍️ « commandes à traiter » · « la commande de Paul part avec Jean » · « Paul est livré »
⏸️ « mets l'agent en pause » · « reprends »
🧠 « si on te demande la livraison à Kribi, dis 2 000 F »
📒 « Paul doit 12 000 » · « Paul a payé 5 000 » · « qui me doit ? »
📅 « mets Paul jeudi à 10 h » · « mes rendez-vous de demain » · « annule le rendez-vous de Awa » · « le numéro de Paul est 690112233 »

Chaque soir, je vous envoie aussi le bilan de la journée.`;

const HELP_WORDS = new Set(["aide", "help", "menu", "?", "commandes possibles", "que peux tu faire", "que peux-tu faire"]);
export function isHelpRequest(text: string) {
  return HELP_WORDS.has(text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[!.\s]+$/g, "").trim());
}

interface CommandContext {
  today: string;
  agentEnabled: boolean;
  products: Array<{ id: string; name: string; price: string | null; category: string | null; outOfStock: boolean; stockQuantity?: number | null }>;
  notices: Array<{ id: string; text: string; endsOn: string | null }>;
  questions: Array<{ n: number; question: string | null; missing: string }>;
}

export function buildInterpreterPrompt(context: CommandContext): string {
  const weekday = formatDay(context.today);
  const products = context.products.map((product) => ({
    id: product.id,
    name: product.name,
    price: product.price,
    category: product.category,
    ...(product.outOfStock ? { enRupture: true } : {}),
    ...(product.stockQuantity != null ? { stock: product.stockQuantity } : {}),
  }));
  return `Tu traduis les messages WhatsApp du PROPRIÉTAIRE d'une entreprise en actions sur son agent commercial. Le propriétaire écrit en français simple, parfois en pidgin ou en anglais, avec des fautes ; ses vocaux arrivent transcrits.

Aujourd'hui : ${weekday} (${context.today}). Agent actuellement : ${context.agentEnabled ? "actif" : "EN PAUSE"}.

ACTIONS POSSIBLES
- {"type":"set_stock","productId":"…","available":false} : article en rupture (available:false) ou de retour en stock (available:true).
- {"type":"set_quantity","productId":"…","quantity":10,"mode":"set"} : le propriétaire donne la quantité qu'il a en stock (« il me reste 10 robes rouges », « j'ai 5 sacs »). "mode":"add" quand il en REÇOIT en plus (« j'ai reçu 20 robes », « ajoute 5 sacs au stock »). Le stock baisse ensuite tout seul à chaque commande.
- {"type":"stock_report"} : état du stock (« mon stock », « qu'est-ce qui va manquer ? », « combien il me reste de robes ? »).
- {"type":"create_promo","code":"NOEL10","percentOff":10,"amountOff":null,"minTotal":null,"endsOn":"AAAA-MM-JJ" ou null,"maxUses":null,"oncePerCustomer":false} : CODE PROMO que les clients donnent en commandant (boutique ou conversation). Soit "percentOff" (1 à 90), soit "amountOff" (montant en FCFA), jamais les deux. "minTotal" = achat minimum ; "maxUses" = nombre de commandes maximum ; "oncePerCustomer" = une fois par client. Seulement quand le propriétaire parle d'un CODE ; une promo générale sans code est une annonce (add_notice).
- {"type":"end_promo","code":"NOEL10"} : arrêter un code. {"type":"list_promos"} : voir les codes.
- {"type":"post_status","text":"…" ou null,"productId":"…" ou null} : PUBLIER TOUT DE SUITE sur le statut WhatsApp de la boutique (« mets la robe rouge en statut », « publie sur mon statut : arrivage de sacs demain »). "productId" pour montrer un article avec sa photo ; "text" = le texte du statut, écrit pour les CLIENTS, court, avec 1 ou 2 emojis (null pour le texte automatique de l'article).
- {"type":"set_auto_status","enabled":true} : statut automatique (chaque nouveau produit et chaque nouveau code promo est publié tout seul sur le statut) ; false pour l'arrêter.
- {"type":"set_price","productId":"…","price":"15000"} : nouveau prix d'un article (garde la devise si le propriétaire en donne une).
- {"type":"add_notice","text":"…","endsOn":"AAAA-MM-JJ" ou null} : annonce temporaire que l'agent dira aux clients (promotion, fermeture, nouveauté, retard de livraison…). Rédige "text" comme une information claire pour l'agent, à la 3e personne (« Promotion : -20 % sur tous les articles. »). "endsOn" = dernier jour inclus : « ce weekend » = le dimanche qui vient, « aujourd'hui » = ${context.today}, « demain » = ${addDays(context.today, 1)} ; null si aucune fin n'est dite.
- {"type":"remove_notice","noticeId":"…"} / {"type":"clear_notices"} / {"type":"list_notices"}.
- {"type":"report","days":1} : chiffres (ventes, clients, commandes). days = 1 (aujourd'hui), 7 (semaine) ou 30 (mois).
- {"type":"list_orders"} : commandes nouvelles à traiter.
- {"type":"set_agent","enabled":false} : mettre l'agent en pause (il ne répond plus aux clients) ; true pour le relancer.
- {"type":"teach","questionNumber":2,"question":null,"answer":"…"} : apprendre une réponse à l'agent. "questionNumber" = numéro d'une question sans réponse du dernier bilan (le propriétaire écrit « pour la 2, … ») ; sinon mets "question" = la question des clients concernée, avec les mots du propriétaire, et questionNumber null.
- {"type":"help"} : le propriétaire demande ce qu'il peut faire.
${CREDIT_PROMPT}
${appointmentPrompt(context.today)}
${DELIVERY_PROMPT}

ARTICLES (utilise uniquement ces identifiants)
${products.length ? JSON.stringify(products) : "Aucun article."}

ANNONCES EN COURS
${context.notices.length ? JSON.stringify(context.notices) : "Aucune."}

QUESTIONS SANS RÉPONSE DU DERNIER BILAN
${context.questions.length ? `Le dernier bilan listait ${context.questions.length} question${context.questions.length > 1 ? "s" : ""} de clients, numérotée${context.questions.length > 1 ? "s" : ""} de 1 à ${context.questions.length}. Leur texte ne t'est pas donné : utilise seulement leur numéro.` : "Aucune."}

RÈGLES
1. Si l'article visé est ambigu (plusieurs articles possibles) ou introuvable, ne fais AUCUNE action sur lui : pose la question dans "message" en citant les noms possibles.
2. Ne devine jamais un prix, une date ou un article. Une demande floue → "message" pour demander une précision.
3. Plusieurs demandes dans un message → plusieurs actions (${MAX_ACTIONS} au plus).
4. Une simple salutation ou un remerciement → aucune action, "message" court et cordial.
5. "message" est en français simple, très court, sans annoncer qu'une action a été faite : le serveur confirme lui-même ce qui a changé.

RÉPONDS UNIQUEMENT avec un objet JSON : {"actions":[…],"message":null}`;
}

// ------------------------------------------------------------------ mémoire courte de l'échange avec le propriétaire

const memory = new Map<string, { turns: AIChatMessage[]; at: number }>();
function recall(key: string, now: number): AIChatMessage[] {
  const entry = memory.get(key);
  if (!entry || now - entry.at > MEMORY_TTL_MS) return [];
  return entry.turns;
}
function remember(key: string, now: number, turns: AIChatMessage[]) {
  memory.set(key, { turns: [...recall(key, now), ...turns].slice(-MEMORY_TURNS), at: now });
  if (memory.size > 500) memory.delete(memory.keys().next().value!);
}

export function resetOwnerCommandStateForTests() {
  memory.clear();
  resetCreditCommandStateForTests();
}

// ------------------------------------------------------------------ exécution

const money = (amount: number) => `${new Intl.NumberFormat("fr-FR").format(amount).replace(/\s/g, " ")} FCFA`;

/** « 15000 », « 15.000 », « 15 000f » → « 15 000 FCFA » ; un texte avec une devise ou des mots est gardé tel quel. */
export function normalizePrice(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!/\d/.test(text)) return null;
  const plain = /^(\d{1,3}(?:[ .,]\d{3})+|\d+)\s*(f|fr|frs|fcfa|cfa|xaf|francs?)?$/i.exec(text);
  if (plain) return money(Number(plain[1]!.replace(/[ .,]/g, "")));
  return text.slice(0, 60);
}

interface ExecutionScope {
  key: string;
  senderNumber: string | null;
}

async function executeAction(organizationId: string, action: OwnerAction, context: CommandContext, now: Date, scope: ExecutionScope): Promise<string> {
  if (CREDIT_ACTION_TYPES.has(action.type)) {
    return executeCreditAction(
      { organizationId, key: scope.key, now, actor: { source: "WHATSAPP", number: scope.senderNumber, name: null } },
      action as CreditAction,
    );
  }
  if (DELIVERY_ACTION_TYPES.has(action.type)) {
    return executeDeliveryAction({ organizationId, now }, action as DeliveryAction);
  }
  if (APPOINTMENT_ACTION_TYPES.has(action.type)) {
    return executeAppointmentAction({ organizationId, now }, action as AppointmentAction);
  }
  const product = "productId" in action ? context.products.find((entry) => entry.id === action.productId) : undefined;
  switch (action.type) {
    case "set_stock": {
      if (!product) return "❓ Je n'ai pas trouvé cet article. Écrivez son nom comme dans votre catalogue.";
      // Revenu alors que son stock compté est à 0 : on arrête de compter (sinon il resterait invendable).
      const stoppedCounting = action.available && product.stockQuantity === 0;
      await prisma.product.updateMany({ where: { id: product.id, organizationId }, data: { outOfStock: !action.available, ...(stoppedCounting ? { stockQuantity: null } : {}) } });
      return action.available
        ? `✅ *${product.name}* : de nouveau disponible. Votre agent peut le vendre.${stoppedCounting ? ` Dites-moi combien vous en avez (« il me reste 10 ${product.name} ») pour que je recompte le stock.` : ""}`
        : `✅ *${product.name}* : en rupture. Votre agent dira aux clients qu'il n'est pas disponible et ne prendra pas de commande.`;
    }
    case "set_quantity": {
      if (!product) return "❓ Je n'ai pas trouvé cet article. Écrivez son nom comme dans votre catalogue.";
      const result = await setProductStock(organizationId, product.id, { quantity: action.quantity, mode: action.mode });
      if (!result) return "❓ Je n'ai pas trouvé cet article. Écrivez son nom comme dans votre catalogue.";
      if (result.after === 0) return `✅ *${product.name}* : 0 en stock, en rupture. Votre agent ne le vend plus.`;
      const counted = action.mode === "add" && result.before !== null
        ? `+${action.quantity} → *${result.after}* en stock.`
        : `*${result.after}* en stock.`;
      return `✅ *${product.name}* : ${counted}${result.before === null ? " Je baisse le stock à chaque commande et je vous préviens quand il en reste peu." : ""}`;
    }
    case "stock_report":
      return stockReport(organizationId);
    case "create_promo": {
      const endsOn = action.endsOn && isValidDay(action.endsOn) ? action.endsOn : null;
      try {
        const promo = await createPromoCode(organizationId, {
          code: action.code,
          percentOff: action.percentOff || null,
          amountOff: action.percentOff ? null : action.amountOff || null,
          minTotal: action.minTotal || null,
          endsOn,
          maxUses: action.maxUses || null,
          oncePerCustomer: action.oncePerCustomer ?? false,
        }, now);
        return `🎁 Code créé : ${describePromoForOwner(promo)}.\nVos clients le donnent à l'agent en commandant, ou le saisissent dans votre boutique en ligne : la réduction est calculée toute seule.${promo.statusQueued ? "\n📣 Je le publie aussi sur votre statut WhatsApp dans 2 minutes." : ""}`;
      } catch (error) {
        return `⚠️ ${(error as Error).message}`;
      }
    }
    case "end_promo": {
      const code = normalizePromoCode(action.code);
      const promo = code ? await prisma.promoCode.findUnique({ where: { organizationId_code: { organizationId, code } } }) : null;
      if (!promo) return `❓ Je ne trouve pas le code ${action.code}. Écrivez « mes codes promo » pour les voir.`;
      await prisma.promoCode.update({ where: { id: promo.id }, data: { active: false } });
      return `🛑 Code *${promo.code}* arrêté : il n'est plus accepté.`;
    }
    case "list_promos": {
      const promos = (await listPromoCodes(organizationId, now)).filter((promo) => promo.status === "active");
      if (!promos.length) return "🎁 Aucun code promo en cours. Écrivez par exemple « crée le code NOEL10 à -10 % jusqu'au 31 décembre ».";
      return `🎁 *Codes promo en cours*\n${promos.slice(0, 10).map((promo) => `• ${describePromoForOwner(promo)}`).join("\n")}`;
    }
    case "post_status": {
      if (action.productId && !product) return "❓ Je n'ai pas trouvé cet article. Écrivez son nom comme dans votre catalogue.";
      if (!action.text?.trim() && !product) return "❓ Que voulez-vous publier ? Écrivez par exemple « publie sur mon statut : arrivage de sacs demain » ou « mets la robe rouge en statut ».";
      try {
        const post = await postStatusNow(organizationId, { text: action.text ?? null, productId: product?.id ?? null }, now);
        const seen = post.audience ? ` (montré à ${post.audience} client${post.audience > 1 ? "s" : ""})` : "";
        return `📣 Publié sur votre statut${seen}${product ? ` : *${product.name}*` : ""}.`;
      } catch (error) {
        return `⚠️ ${(error as Error).message}`;
      }
    }
    case "set_auto_status": {
      await updateStatusSettings(organizationId, { enabled: action.enabled });
      return action.enabled
        ? `📣 Statut automatique activé : chaque nouveau produit (avec sa photo) et chaque nouveau code promo sera publié sur votre statut, aux heures d'ouverture, ${STATUS_LIMITS.perDay} par jour au maximum.`
        : "🔕 Statut automatique arrêté. Vous pouvez toujours publier à la demande : « mets la robe rouge en statut ».";
    }
    case "set_price": {
      if (!product) return "❓ Je n'ai pas trouvé cet article. Écrivez son nom comme dans votre catalogue.";
      const price = normalizePrice(action.price);
      if (!price) return `❓ Je n'ai pas compris le nouveau prix de *${product.name}*. Écrivez par exemple « ${product.name} 15000 ».`;
      await prisma.product.updateMany({ where: { id: product.id, organizationId }, data: { price } });
      return `✅ *${product.name}* : ${product.price ? `${product.price} → ` : ""}*${price}*.`;
    }
    case "add_notice": {
      const endsOn = action.endsOn && isValidDay(action.endsOn) && action.endsOn >= context.today ? action.endsOn : null;
      try {
        const notice = await addNotice(organizationId, { text: action.text, endsOn }, now);
        return `📢 Annonce ajoutée${notice.endsOn ? ` jusqu'au ${formatDay(notice.endsOn)} inclus` : " (jusqu'à ce que vous la retiriez)"} :\n« ${notice.text} »\nVotre agent en parlera aux clients.`;
      } catch (error) {
        return `⚠️ ${(error as Error).message}`;
      }
    }
    case "remove_notice": {
      const notice = context.notices.find((entry) => entry.id === action.noticeId);
      if (!notice) return "❓ Je n'ai pas trouvé cette annonce. Écrivez « annonces » pour voir celles en cours.";
      await removeNotice(organizationId, notice.id).catch(() => undefined);
      return `🗑️ Annonce retirée : « ${notice.text} »`;
    }
    case "clear_notices": {
      const count = await clearNotices(organizationId);
      return count ? `🗑️ ${count > 1 ? `Les ${count} annonces ont été retirées` : "L'annonce a été retirée"}.` : "Il n'y avait aucune annonce en cours.";
    }
    case "list_notices": {
      const notices = await listActiveNotices(organizationId, now);
      if (!notices.length) return "📢 Aucune annonce en cours. Écrivez par exemple « promo -10 % jusqu'à samedi ».";
      return `📢 *Annonces en cours*\n${notices.map((notice, index) => `${index + 1}. ${notice.text}${notice.endsOn ? ` (jusqu'au ${formatDay(notice.endsOn)})` : ""}`).join("\n")}`;
    }
    case "report": {
      const data = await collectReport(organizationId, action.days, now);
      // Quelle que soit la période : « 1 : … » répond toujours à la liste que le propriétaire a sous les yeux.
      await rememberReportQuestions(organizationId, questionsOf(data));
      return buildReportText(data);
    }
    case "list_orders": {
      const orders = await prisma.order.findMany({
        where: { organizationId, status: "NEW" },
        orderBy: { createdAt: "asc" },
        take: 8,
        select: { customerName: true, deliveryAddress: true, items: true, total: true, paymentStatus: true },
      });
      const count = await prisma.order.count({ where: { organizationId, status: "NEW" } });
      if (!count) return "🛍️ Aucune nouvelle commande à traiter.";
      const lines = orders.map((order) => {
        const items = (Array.isArray(order.items) ? order.items : [])
          .map((line) => line as { name?: unknown; quantity?: unknown })
          .map((line) => `${typeof line.quantity === "number" ? line.quantity : 1} × ${typeof line.name === "string" ? line.name : "article"}`)
          .join(", ");
        return `• *${order.customerName}* : ${items}${order.total ? ` — ${money(order.total)}` : ""}${order.deliveryAddress ? ` — ${order.deliveryAddress}` : ""}${order.paymentStatus === "PAID" ? " ✅ payée" : ""}`;
      });
      return `🛍️ *${count} commande${count > 1 ? "s" : ""} à traiter*\n${lines.join("\n")}${count > orders.length ? `\n… et ${count - orders.length} autre${count - orders.length > 1 ? "s" : ""} dans le tableau de bord.` : ""}`;
    }
    case "set_agent": {
      await getOrCreateAiSettings(organizationId); // une entreprise sans réglages IA en reçoit, sinon rien ne changerait
      await prisma.aiSettings.update({ where: { organizationId }, data: { aiEnabled: action.enabled } });
      return action.enabled
        ? "▶️ Votre agent répond de nouveau aux clients."
        : "⏸️ Votre agent est en pause : il ne répond plus aux clients. Écrivez « reprends » pour le relancer.";
    }
    case "teach":
      return teach(organizationId, action, context.questions);
    case "help":
      return HELP_TEXT;
    default:
      return "Je n'ai pas compris. Écrivez « aide » pour voir ce que vous pouvez me demander.";
  }
}

async function stockReport(organizationId: string): Promise<string> {
  const tracked = await prisma.product.findMany({
    where: { organizationId, active: true, stockQuantity: { not: null } },
    select: { name: true, stockQuantity: true, lowStockAlert: true },
    orderBy: { stockQuantity: "asc" },
    take: 15,
  });
  if (!tracked.length) return "📦 Vous ne comptez encore aucun stock. Écrivez par exemple « il me reste 10 robes rouges » : je baisserai le stock à chaque commande et vous préviendrai quand il en reste peu.";
  const total = await prisma.product.count({ where: { organizationId, active: true, stockQuantity: { not: null } } });
  const lines = tracked.map((product) => {
    const left = product.stockQuantity ?? 0;
    return `• ${product.name} : ${left === 0 ? "épuisé 🚫" : `${left}${left <= product.lowStockAlert ? " ⚠️" : ""}`}`;
  });
  return `📦 *Votre stock* (les plus bas d'abord)\n${lines.join("\n")}${total > tracked.length ? `\n… et ${total - tracked.length} autre${total - tracked.length > 1 ? "s" : ""} dans le tableau de bord.` : ""}`;
}

async function teach(organizationId: string, action: Extract<OwnerAction, { type: "teach" }>, questions: CommandContext["questions"]): Promise<string> {
  const fromReport = action.questionNumber ? questions.find((question) => question.n === action.questionNumber) : undefined;
  if (action.questionNumber && !fromReport) return `❓ Je ne trouve pas la question n° ${action.questionNumber} du dernier bilan.`;
  const question = fromReport ? fromReport.question ?? fromReport.missing : action.question?.trim() || "";
  try {
    await createCorrection(organizationId, { question, correctReply: action.answer });
  } catch (error) {
    return `⚠️ ${(error as Error).message}`;
  }
  return question
    ? `🧠 C'est noté. Quand un client demandera « ${question} », votre agent répondra :\n« ${action.answer} »`
    : `🧠 C'est noté, votre agent s'en souviendra :\n« ${action.answer} »`;
}

/**
 * « 2 : la livraison coûte 1 000 F » en réponse au bilan : reconnu par le serveur, sans passer par l'IA.
 * Le texte des questions vient des clients : il n'est jamais donné à l'IA qui exécute les ordres du propriétaire.
 */
export function parseNumberedAnswer(text: string): { questionNumber: number; answer: string } | null {
  const match = /^\s*(?:(?:question|n°|no\.?|numéro)\s*)?(\d{1,2})\s*[:.)=\-–—]\s*(\S[\s\S]*)$/i.exec(text);
  if (!match) return null;
  const answer = match[2]!.replace(/\s+/g, " ").trim().slice(0, 1000);
  return /\p{L}/u.test(answer) ? { questionNumber: Number(match[1]), answer } : null;
}

async function loadContext(organizationId: string, text: string, now: Date): Promise<CommandContext> {
  const [today, settings, products, notices, questions] = await Promise.all([
    localToday(organizationId, now),
    prisma.aiSettings.findUnique({ where: { organizationId }, select: { aiEnabled: true } }),
    prisma.product.findMany({
      where: { organizationId, active: true },
      select: { id: true, name: true, description: true, category: true, price: true, outOfStock: true, stockQuantity: true },
      orderBy: { updatedAt: "desc" },
      take: 500,
    }),
    listActiveNotices(organizationId, now),
    readReportQuestions(organizationId),
  ]);
  const candidates = selectCatalogForPrompt(products, { queries: [{ text, weight: 1 }], limit: CANDIDATE_PRODUCTS }).detailed;
  return {
    today,
    agentEnabled: settings?.aiEnabled ?? true,
    products: candidates.map(({ id, name, price, category, outOfStock, stockQuantity }) => ({ id, name, price, category, outOfStock, stockQuantity: stockQuantity ?? null })),
    notices: notices.map(({ id, text: noticeText, endsOn }) => ({ id, text: noticeText, endsOn })),
    questions,
  };
}

let providersForTests: AIProvider[] | null = null;
/** Réservé aux tests : remplace les fournisseurs IA (null pour revenir aux vrais). */
export function setOwnerCommandProvidersForTests(providers: AIProvider[] | null) {
  providersForTests = providers;
}

async function interpret(systemPrompt: string, history: AIChatMessage[], providers: AIProvider[]): Promise<Interpretation | null> {
  for (const provider of providers) {
    try {
      const result = await provider.generateResponse({ systemPrompt, history });
      const parsed = parseInterpretation(result.rawText);
      if (parsed) return parsed;
      console.warn(`[owner-control] Réponse illisible de ${provider.name}.`);
    } catch (error) {
      console.error(`[owner-control] Échec avec ${provider.name} :`, (error as Error)?.message ?? error);
    }
  }
  return null;
}

/**
 * Répond à un message du propriétaire. Renvoie le texte à lui envoyer (jamais vide). Ne lève jamais.
 * `conversationKey` distingue les échanges (un numéro de gestion, ou la discussion « Moi »).
 */
export async function answerOwnerMessage(organizationId: string, conversationKey: string, text: string, now = new Date(), senderJid?: string): Promise<string> {
  try {
    const clean = text.replace(/^\[Transcription audio\]\s*/, "").trim();
    if (!clean) return HELP_TEXT;
    if (isHelpRequest(clean)) return HELP_TEXT;

    const key = `${organizationId}|${conversationKey}`;
    // Le numéro de la personne qui écrit (pas un identifiant « @lid ») : il est gardé sur la ligne du cahier.
    const jid = senderJid ?? conversationKey;
    const senderNumber = jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0]!.split(":")[0]! : null;
    const scope: ExecutionScope = { key, senderNumber };

    // « 2 » pour choisir un client, « annule » : sans passer par l'IA.
    const shortcut = await handleCreditShortcut({ organizationId, key, now, actor: { source: "WHATSAPP", number: senderNumber, name: null } }, clean);
    if (shortcut !== null) return shortcut;
    const numbered = parseNumberedAnswer(clean);
    if (numbered) {
      const questions = await readReportQuestions(organizationId);
      if (questions.some((question) => question.n === numbered.questionNumber)) {
        const action = { type: "teach" as const, questionNumber: numbered.questionNumber, question: null, answer: numbered.answer };
        const reply = await teach(organizationId, action, questions);
        remember(key, now.getTime(), [
          { role: "user", content: clean.slice(0, 2000) },
          { role: "assistant", content: JSON.stringify({ actions: [action], message: null }) },
        ]);
        return reply;
      }
    }

    forgetCreditUndo(key);
    const context = await loadContext(organizationId, clean, now);
    const history: AIChatMessage[] = [...recall(key, now.getTime()), { role: "user", content: clean.slice(0, 2000) }];
    const interpretation = await interpret(buildInterpreterPrompt(context), history, providersForTests ?? getRawProviders());
    if (!interpretation) {
      return "⚠️ Je n'arrive pas à comprendre votre demande pour le moment (service d'IA indisponible). Réessayez dans un instant, ou faites le changement dans le tableau de bord.";
    }

    const parts: string[] = [];
    for (const action of interpretation.actions) parts.push(await executeAction(organizationId, action, context, now, scope));
    if (interpretation.message && (!parts.length || !interpretation.actions.every((action) => action.type === "help" || action.type === "report"))) {
      parts.push(interpretation.message);
    }
    const reply = parts.join("\n\n") || "Je n'ai pas compris. Écrivez « aide » pour voir ce que vous pouvez me demander.";
    // On garde une trace courte de l'échange pour comprendre la suite (« oui », « et la bleue aussi »).
    // Le tour de l'assistant reste au format JSON attendu, pour que le modèle continue de répondre ainsi.
    remember(key, now.getTime(), [
      { role: "user", content: clean.slice(0, 2000) },
      { role: "assistant", content: JSON.stringify({ actions: interpretation.actions, message: interpretation.message }).slice(0, 1500) },
    ]);
    return reply;
  } catch (error) {
    console.error(`❌ [org:${organizationId}] Commande du propriétaire non traitée :`, error);
    return "⚠️ Un problème est survenu. Réessayez dans un instant, ou faites le changement dans le tableau de bord.";
  }
}
