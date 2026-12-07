import { formatAmount } from "../orders/order-logic.js";
import type { CreditLanguage } from "./credit-rules.js";

/** Texte d'une ligne : sans caractères de contrôle ni mise en forme WhatsApp, coupé par caractère (jamais au milieu d'un émoji). */
export function cleanInlineText(text: string, max: number): string {
  const flat = text
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : flat;
}

function formatDueDay(dueOn: string, language: CreditLanguage): string {
  const [y, m, d] = dueOn.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  const locale = language === "fr" ? "fr-FR" : "en-GB";
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: "UTC" }).format(date);
}

export interface ReminderTextInput {
  language: CreditLanguage;
  business: string;
  amount: number;
  dueOn: string | null;
  /** Numéro du rappel (1, 2, 3…) : les textes tournent pour ne jamais envoyer deux fois le même. */
  number: number;
}

type Template = (business: string, amount: string, due: string | null) => string;

const TEMPLATES: Record<CreditLanguage, Template[]> = {
  fr: [
    (b, a, due) => `Bonjour 👋 C'est *${b}*. Petit rappel amical : il reste ${a} à régler${due ? ` (prévu pour le ${due})` : ""}. Merci beaucoup et bonne journée !`,
    (b, a) => `Bonjour, ici *${b}* 😊 Nous revenons vers vous pour les ${a} qui restent à payer. Dites-nous quand vous pourrez passer ou envoyer le paiement. Merci !`,
    (b, a) => `Bonjour, c'est encore *${b}*. Il reste ${a} sur votre compte chez nous. Si vous avez déjà payé, dites-le-nous simplement et nous vérifions. Merci de votre confiance 🙏`,
  ],
  en: [
    (b, a, due) => `Hello 👋 This is *${b}*. Friendly reminder: ${a} is still to be paid${due ? ` (due on ${due})` : ""}. Thank you and have a nice day!`,
    (b, a) => `Hello, *${b}* here 😊 Just following up on the ${a} still outstanding. Let us know when you can pay. Thank you!`,
    (b, a) => `Hello, it's *${b}* again. ${a} is still open on your account with us. If you've already paid, just tell us and we'll check. Thank you 🙏`,
  ],
  pcm: [
    (b, a, due) => `Hello 👋 Na *${b}* dis. Small reminder: ${a} still remain for pay${due ? ` (we bin talk ${due})` : ""}. Tank you well well!`,
    (b, a) => `Hello, na *${b}* 😊 We di follow up for the ${a} wey still remain. Tell us when you go fit pay. Tank you!`,
    (b, a) => `Hello, na *${b}* again. ${a} still dey for your account. If you don already pay, just tell us make we check. Tank you 🙏`,
  ],
};

/**
 * Texte d'un rappel de paiement. Jamais le nom du client (le numéro peut être partagé), toujours poli,
 * et sans rien qui ressemble à une menace.
 */
export function buildReminderText(input: ReminderTextInput): string {
  const templates = TEMPLATES[input.language] ?? TEMPLATES.fr;
  const index = (Math.max(1, Math.floor(input.number)) - 1) % templates.length;
  const business = cleanInlineText(input.business, 60) || "votre boutique";
  const due = input.dueOn ? formatDueDay(input.dueOn, input.language) : null;
  return templates[index]!(business, formatAmount(input.amount), due);
}

/** Ce que l'agent sait du crédit du client qui écrit (null : l'entreprise n'utilise pas le cahier). */
export type CreditPromptInput =
  | null
  | { found: false }
  | { found: true; balance: number; dueOn: string | null; lastPayment: { amount: number; occurredOn: string } | null };

const formatDay = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
};

/** Section du prompt « CAHIER DE CRÉDIT ». Les montants viennent du cahier, jamais de l'IA. */
export function buildCreditPromptSection(credit: CreditPromptInput): string | null {
  if (!credit) return null;
  let status: string;
  if (!credit.found) {
    status = "aucun compte crédit n'est relié à ce numéro WhatsApp. Tu ne sais PAS si ce client doit quelque chose : ne dis jamais qu'il ne doit rien. S'il demande ce qu'il doit, dis que le responsable va vérifier et lui répondre.";
  } else if (credit.balance > 0) {
    status = `ce client doit actuellement ${formatAmount(credit.balance)} à l'entreprise${credit.dueOn ? ` (paiement promis pour le ${formatDay(credit.dueOn)})` : ""}.`;
    if (credit.lastPayment) status += ` Dernier paiement noté : ${formatAmount(credit.lastPayment.amount)} le ${formatDay(credit.lastPayment.occurredOn)}.`;
  } else {
    status = "le compte de ce client est à jour : il ne doit rien en ce moment.";
  }
  return `CAHIER DE CRÉDIT (achats à crédit chez l'entreprise)
Statut : ${status}
Règles :
- N'en parle que si le client en parle (dette, crédit, ce qu'il doit, un rappel de paiement reçu). Ne réclame jamais l'argent toi-même.
- Donne uniquement le montant ci-dessus, sans le recalculer ni l'arrondir. Ne dis jamais qu'une dette est réglée, effacée ou annulée : seul le responsable met le cahier à jour.
- Reste poli et chaleureux, sans pression ni menace. Tu ne peux pas accorder de délai ni de réduction : propose que le responsable le recontacte.
- Si le client dit qu'il a payé sa dette (ou envoie une preuve de paiement pour elle), ajoute "debtPaymentClaimed": true à ta réponse JSON et dis que le responsable va vérifier puis mettre son compte à jour. Sinon n'ajoute pas ce champ.
- Ces informations concernent UNIQUEMENT ce client : ne les donne jamais pour une autre personne.`;
}
