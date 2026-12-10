import { addDays, formatLocalDate, weekdayOf } from "../appointments/availability.js";

/** Montant maximal d'une ligne du cahier (50 millions de FCFA). */
export const MAX_CREDIT_AMOUNT = 50_000_000;
/** Un client qui dit avoir payé n'est plus relancé pendant ce délai : le propriétaire vérifie. */
export const CLAIM_PAUSE_DAYS = 7;
/** Pas de rappel automatique si la conversation a bougé récemment (le client et l'entreprise se parlent déjà). */
export const RECENT_CONVERSATION_MS = 2 * 3600_000;

export const CREDIT_LANGUAGES = ["fr", "en", "pcm"] as const;
export type CreditLanguage = (typeof CREDIT_LANGUAGES)[number];

export function isCreditLanguage(value: unknown): value is CreditLanguage {
  return typeof value === "string" && (CREDIT_LANGUAGES as readonly string[]).includes(value);
}

/** Nom comparable : sans accents, minuscules, espaces simples. */
export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Montant écrit ou dicté : « 12 000 », « 12000f », « 12.000 FCFA », « 12k », « 1,5k », « 2 millions ».
 * Renvoie null si ce n'est pas un montant entier positif plausible.
 */
export function parseAmount(input: string): number | null {
  let text = input.toLowerCase().replace(/[\s  ]/g, "");
  text = text.replace(/(?:fcfa|cfa|francs?|frs?|xaf|f)$/u, "");
  let multiplier = 1;
  const suffix = /^(.*?)(k|mille|millions?|m)$/u.exec(text);
  if (suffix) {
    text = suffix[1]!;
    multiplier = suffix[2] === "k" || suffix[2] === "mille" ? 1000 : 1_000_000;
  }
  if (!text) return null;
  let value: number;
  if (multiplier > 1 && /^\d+(?:[.,]\d{1,3})?$/.test(text)) {
    value = Number(text.replace(",", ".")) * multiplier;
  } else if (/^\d{1,3}(?:[.,]\d{3})+$/.test(text) || /^\d+$/.test(text)) {
    value = Number(text.replace(/[.,]/g, "")) * multiplier;
  } else {
    return null;
  }
  value = Math.round(value);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_CREDIT_AMOUNT ? value : null;
}

// ----- Solde et cycle de relance -----

/** Ce qui change sur la fiche quand une ligne est ajoutée ou annulée. */
export interface CreditBalanceState {
  balance: number;
  owingSince: Date | null;
  dueOn: string | null;
  reminderCount: number;
  maxReachedAt: Date | null;
  paymentClaimedAt: Date | null;
  lastPaymentAt: Date | null;
}

export type CreditChange =
  | { kind: "DEBT"; amount: number; dueOn?: string | null }
  | { kind: "PAYMENT"; amount: number }
  | { kind: "VOID_DEBT"; amount: number }
  | { kind: "VOID_PAYMENT"; amount: number };

/**
 * Nouveau solde après une opération. Le solde ne devient jamais négatif (le service refuse avant).
 * Un cycle de relance commence quand une dette arrive sur un solde nul ; il ne recommence jamais
 * quand une annulation fait repasser le solde au-dessus de zéro (sinon le plafond de rappels sauterait).
 */
export function applyCreditChange(state: CreditBalanceState, change: CreditChange, now: Date): CreditBalanceState {
  const settled = (): CreditBalanceState => ({ ...state, balance: 0, paymentClaimedAt: null });
  switch (change.kind) {
    case "DEBT": {
      const balance = state.balance + change.amount;
      if (state.balance <= 0) {
        return {
          ...state,
          balance,
          owingSince: now,
          dueOn: change.dueOn ?? null,
          reminderCount: 0,
          maxReachedAt: null,
          paymentClaimedAt: null,
        };
      }
      return { ...state, balance, dueOn: change.dueOn ?? state.dueOn };
    }
    case "PAYMENT": {
      const balance = Math.max(0, state.balance - change.amount);
      if (balance === 0) return { ...settled(), lastPaymentAt: now };
      return { ...state, balance, paymentClaimedAt: null, lastPaymentAt: now };
    }
    case "VOID_DEBT": {
      const balance = Math.max(0, state.balance - change.amount);
      if (balance === 0) return settled();
      return { ...state, balance };
    }
    case "VOID_PAYMENT": {
      // Le paiement annulé n'a jamais eu lieu : la dette reprend là où elle en était (compteur, échéance, « à appeler »).
      return { ...state, balance: state.balance + change.amount, owingSince: state.owingSince ?? now };
    }
  }
}

// ----- Rappels -----

export interface CreditReminderSettings {
  remindersEnabled: boolean;
  firstReminderAfterDays: number;
  repeatEveryDays: number;
  maxReminders: number;
  skipSundays: boolean;
}

export interface CreditReminderCustomer {
  balance: number;
  owingSince: Date | null;
  dueOn: string | null;
  remindersPaused: boolean;
  reminderCount: number;
  lastReminderAt: Date | null;
  paymentClaimedAt: Date | null;
  lastPaymentAt: Date | null;
}

/** État du contact WhatsApp relié à la fiche. */
export interface CreditContactState {
  jid: string;
  optedOut: boolean;
  ignored: boolean;
  manager: boolean;
  hasWritten: boolean;
  lastMessageAt: Date | null;
  /** Le propriétaire a repris la conversation à la main (et la reprise n'a pas expiré). */
  handedOver?: boolean;
}

export type CreditReminderBlocker =
  | "disabled"
  | "settled"
  | "paused"
  | "max_reached"
  | "claimed"
  | "no_phone"
  | "not_linked"
  | "opted_out"
  | "ignored"
  | "manager"
  | "hidden_number"
  | "never_wrote"
  | "not_yet"
  | "recent_conversation"
  | "handed_over"
  | "sunday";

export interface CreditReminderDecision {
  due: boolean;
  reason: CreditReminderBlocker | null;
  /** Jour local (AAAA-MM-JJ) à partir duquel le prochain rappel peut partir, si on le connaît. */
  nextOn: string | null;
}

/** Jour local du prochain rappel, sans tenir compte du contact ni du dimanche. */
export function nextReminderDay(customer: CreditReminderCustomer, settings: CreditReminderSettings, timezone: string): string | null {
  const localDay = (date: Date) => formatLocalDate(date, timezone);
  // Un paiement partiel repousse le rappel suivant : le client montre sa bonne volonté.
  const afterPayment = customer.lastPaymentAt && (!customer.owingSince || customer.lastPaymentAt > customer.owingSince)
    ? addDays(localDay(customer.lastPaymentAt), settings.repeatEveryDays)
    : null;
  if (customer.reminderCount === 0 || !customer.lastReminderAt) {
    const first = customer.dueOn ?? (customer.owingSince ? addDays(localDay(customer.owingSince), settings.firstReminderAfterDays) : null);
    if (!first) return afterPayment;
    return afterPayment && afterPayment > first ? afterPayment : first;
  }
  const anchor = customer.lastPaymentAt && customer.lastPaymentAt > customer.lastReminderAt ? customer.lastPaymentAt : customer.lastReminderAt;
  return addDays(localDay(anchor), settings.repeatEveryDays);
}

/**
 * Un rappel automatique peut-il partir maintenant ? Les raisons d'attente sont aussi affichées au propriétaire
 * (« jamais écrit », « STOP », « numéro masqué »…). Les horaires d'ouverture, la connexion et les plafonds sont
 * vérifiés par la tâche d'envoi.
 */
export function reminderDecision(
  customer: CreditReminderCustomer & { phone?: string | null },
  settings: CreditReminderSettings,
  contact: CreditContactState | null,
  now: Date,
  timezone: string,
): CreditReminderDecision {
  const nextOn = customer.balance > 0 ? nextReminderDay(customer, settings, timezone) : null;
  const stop = (reason: CreditReminderBlocker): CreditReminderDecision => ({ due: false, reason, nextOn });
  if (customer.balance <= 0) return { due: false, reason: "settled", nextOn: null };
  if (customer.remindersPaused) return stop("paused");
  if (customer.reminderCount >= settings.maxReminders) return stop("max_reached");
  if (customer.paymentClaimedAt && now.getTime() - customer.paymentClaimedAt.getTime() < CLAIM_PAUSE_DAYS * 24 * 3600_000) return stop("claimed");
  if (!contact) return stop(customer.phone ? "not_linked" : "no_phone");
  if (contact.optedOut) return stop("opted_out");
  if (contact.ignored) return stop("ignored");
  if (contact.manager) return stop("manager");
  if (!contact.jid.endsWith("@s.whatsapp.net")) return stop("hidden_number");
  if (!contact.hasWritten) return stop("never_wrote");
  if (!settings.remindersEnabled) return stop("disabled");
  const today = formatLocalDate(now, timezone);
  if (!nextOn || today < nextOn) return stop("not_yet");
  if (contact.lastMessageAt && now.getTime() - contact.lastMessageAt.getTime() < RECENT_CONVERSATION_MS) return stop("recent_conversation");
  if (contact.handedOver) return stop("handed_over");
  if (settings.skipSundays && weekdayOf(today) === "sun") return stop("sunday");
  return { due: true, reason: null, nextOn };
}

/** Raisons « durables » : le rappel automatique ne partira jamais tant qu'elles restent vraies (le tableau de bord propose l'envoi manuel). */
const PERMANENT_BLOCKERS: ReadonlySet<CreditReminderBlocker> = new Set(["no_phone", "not_linked", "opted_out", "ignored", "manager", "hidden_number", "never_wrote"]);

export function isPermanentBlocker(reason: CreditReminderBlocker | null): boolean {
  return reason !== null && PERMANENT_BLOCKERS.has(reason);
}

export const REMINDER_BLOCKER_LABELS: Record<CreditReminderBlocker, string> = {
  disabled: "rappels désactivés",
  settled: "rien à payer",
  paused: "rappels en pause",
  max_reached: "tous les rappels envoyés",
  claimed: "dit avoir payé",
  no_phone: "pas de numéro",
  not_linked: "n'a jamais écrit",
  opted_out: "a écrit STOP",
  ignored: "numéro ignoré",
  manager: "numéro de gestion",
  hidden_number: "numéro masqué",
  never_wrote: "n'a jamais écrit",
  not_yet: "pas encore",
  recent_conversation: "conversation en cours",
  handed_over: "conversation reprise par vous",
  sunday: "dimanche",
};
