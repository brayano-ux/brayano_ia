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
