/**
 * Garde-fou « promesses non tenues ».
 *
 * Le modèle peut écrire « votre rendez-vous est confirmé » (ou « annulé », « commande
 * enregistrée »…) sans renseigner le champ `booking` / `order` : le client croit alors
 * à une action que le serveur n'a jamais faite. On détecte ces promesses en les comparant
 * à l'état réel (base de données). Détection volontairement prudente : mieux vaut rater
 * une promesse que bloquer une réponse légitime.
 */

export type UnbackedClaim = "booking_confirmed" | "booking_cancelled" | "order_recorded" | "order_cancelled" | "payment_confirmed" | "debt_cleared";

const BOOKING_CONFIRMED =
  /(?:rendez[\s-]?vous|rdv|r[ée]servation|cr[ée]neau)[^.!?\n]{0,60}?(?:confirmé(?:e|es|s)?(?![\p{L}])|enregistré(?:e|es|s)?(?![\p{L}])|r[ée]servé(?:e|es|s)?(?![\p{L}])|programmé(?:e|es|s)?(?![\p{L}])|reprogrammé(?:e|es|s)?(?![\p{L}])|d[ée]placé(?:e|es|s)?(?![\p{L}])|noté(?:e|es|s)?(?![\p{L}]))|(?:appointment|booking)[^.!?\n]{0,40}?(?:confirmed|booked|scheduled|rescheduled|moved)(?![\p{L}])/giu;
const BOOKING_CANCELLED =
  /(?:rendez[\s-]?vous|rdv|r[ée]servation)[^.!?\n]{0,60}?(?:annulé(?:e|es|s)?(?![\p{L}])|supprimé(?:e|es|s)?(?![\p{L}]))|(?:appointment|booking)[^.!?\n]{0,40}?cancell?ed(?![\p{L}])/giu;
const ORDER_RECORDED =
  /commande[^.!?\n]{0,60}?(?:enregistré(?:e|es|s)?(?![\p{L}])|validé(?:e|es|s)?(?![\p{L}])|confirmé(?:e|es|s)?(?![\p{L}])|noté(?:e|es|s)?(?![\p{L}])|prise en compte)|order[^.!?\n]{0,40}?(?:recorded|placed|confirmed|registered)(?![\p{L}])/giu;
const ORDER_CANCELLED = /commande[^.!?\n]{0,60}?annulé(?:e|es|s)?(?![\p{L}])|order[^.!?\n]{0,40}?cancell?ed(?![\p{L}])/giu;

/** Seul le propriétaire peut confirmer un paiement : l'IA ne le voit jamais dans son compte Mobile Money. */
const PAYMENT_CONFIRMED =
  /(?:paiement|virement|transfert|versement|d[ée]p[ôo]t|payment|transfer|deposit)[^.!?\n]{0,50}?(?:re[çc]u(?:e|es|s)?(?![\p{L}])|confirm[ée](?:e|es|s)?(?![\p{L}])|valid[ée](?:e|es|s)?(?![\p{L}])|received|confirmed|verified)|(?:bien\s+)?(?:re[çc]u|confirm[ée]|valid[ée]|received|confirmed|verified)[^.!?\n]{0,25}?(?:votre|le|ce|your|the)\s+(?:paiement|virement|transfert|versement|d[ée]p[ôo]t|payment|transfer|deposit)/giu;

/** Une phrase conditionnelle ou future (« dès que votre paiement sera confirmé ») n'affirme rien. */
const CONDITIONAL = /\b(?:d[èe]s que|une fois|quand|lorsque|apr[èe]s|si|d[èe]s|tant que|until|once|when|after|if|as soon as|va|vont|allons|sera|seront|will)\b|v[ée]rifi/i;

function claimsPayment(text: string): boolean {
  return text.split(/(?<=[.!?\n])/).some((sentence) => {
    PAYMENT_CONFIRMED.lastIndex = 0;
    return PAYMENT_CONFIRMED.test(sentence) && !NEGATION.test(sentence) && !CONDITIONAL.test(sentence);
  });
}

/** « le rendez-vous n'est pas encore confirmé » ne doit pas compter comme une promesse. */
const NEGATION = /\b(?:pas|jamais|non|ni|not|never|no)\b|n['’]/i;

function claims(pattern: RegExp, text: string): boolean {
  for (const match of text.matchAll(pattern)) {
    if (!NEGATION.test(match[0])) return true;
  }
  return false;
}

// ----- Cahier de crédit : « votre dette est réglée » -----

/** Une affirmation tient dans une proposition : on coupe aussi sur les virgules, parenthèses, tirets et « et / mais ». */
const CLAUSE_SPLIT = /[.!?\n,;:()]|\s[–—-]\s|\s(?:et|mais|and|but)\s/iu;
const SHORT_GAP = "[^.!?\\n,;:]{0,40}?";
const DEBT_SUBJECT = "(?:dette|cr[ée]dit|ardoise|compte|solde|debt|balance|account)";
const SETTLED_WORD = "(?:r[ée]gl[ée](?:e|es|s)?|sold[ée](?:e|es|s)?|pay[ée](?:e|es|s)?|effac[ée](?:e|es|s)?|annul[ée](?:e|es|s)?|rembours[ée](?:e|es|s)?|[àa] jour|cleared|settled|paid(?:\\s+off)?|cleared off|up to date)(?![\\p{L}])";
const DEBT_SETTLED = new RegExp(`${DEBT_SUBJECT}${SHORT_GAP}${SETTLED_WORD}`, "iu");
/** Formulations qui disent directement que le client ne doit rien (la négation fait partie de l'affirmation). */
const DEBT_NOTHING_OWED =
  /(?:vous\s+ne\s+(?:me\s+|nous\s+)?devez\s+(?:plus\s+)?rien|tu\s+ne\s+(?:me\s+|nous\s+)?dois\s+(?:plus\s+)?rien|(?:vous\s+[êe]tes|tu\s+es)\s+quittes?|tout\s+est\s+r[ée]gl[ée](?!\s+pour)|plus\s+rien\s+[àa]\s+payer(?!\s+(?:[àa]|pour|chez|sur))|rien\s+[àa]\s+payer(?!\s+(?:[àa]|pour|chez|sur))|you(?:'re|’re|\s+are)\s+all\s+settled|you\s+owe\s+(?:us\s+|me\s+)?nothing|you\s+don'?t\s+owe\s+(?:us\s+|me\s+)?anything|(?:solde|reste|balance)\s*(?:est\s+(?:de\s+)?|:|is\s+|of\s+)?0\s*(?:f(?:cfa)?|xaf)(?![\p{L}]))/iu;
const DEBT_NEGATION = /\b(?:pas|jamais|non|ni|plus|not|never|no|yet|encore)\b|n['’]|partiel|partly|partially|reste|remaining|still/iu;
const DEBT_CONDITIONAL = /\b(?:d[èe]s que|une fois|quand|lorsque|si|tant que|until|once|when|after|if|as soon as|va|vont|sera|seront|will|pourra|can)\b|v[ée]rifi|check/iu;

function claimsDebtCleared(text: string): boolean {
  return text.split(/(?<=[.!?\n])/).some((sentence) => {
    if (DEBT_CONDITIONAL.test(sentence)) return false;
    if (DEBT_NOTHING_OWED.test(sentence)) return true;
    return sentence.split(CLAUSE_SPLIT).some((clause) => DEBT_SETTLED.test(clause) && !DEBT_NEGATION.test(clause));
  });
}

export interface ClaimCheckInput {
  reply: string;
  agendaEnabled: boolean;
  ordersEnabled: boolean;
  booking?: { action: string } | null | undefined;
  order?: { action: string } | null | undefined;
  /** Le client a un rendez-vous réservé à venir. */
  hasUpcomingAppointment: boolean;
  /** Le client a une commande non annulée récente. */
  hasRecentOrder: boolean;
  /** Le client a une commande encore « Nouvelle » (annulable). */
  hasOpenNewOrder: boolean;
  /** Solde dû d'après le cahier de crédit (0 si rien, ou si l'entreprise n'a pas de cahier). */
  debtBalance?: number;
  /** L'entreprise tient un cahier mais ce numéro n'y est relié à aucune fiche : on ne sait pas s'il doit. */
  debtUnknown?: boolean;
}

export function findUnbackedClaims(input: ClaimCheckInput): UnbackedClaim[] {
  const found: UnbackedClaim[] = [];
  const { reply } = input;

  if (claimsPayment(reply)) found.push("payment_confirmed");
  if (((input.debtBalance ?? 0) > 0 || input.debtUnknown) && claimsDebtCleared(reply)) found.push("debt_cleared");

  if (input.agendaEnabled && !input.booking) {
    if (!input.hasUpcomingAppointment && claims(BOOKING_CONFIRMED, reply)) found.push("booking_confirmed");
    if (input.hasUpcomingAppointment && claims(BOOKING_CANCELLED, reply)) found.push("booking_cancelled");
  }
  if (input.ordersEnabled && !input.order) {
    if (!input.hasRecentOrder && claims(ORDER_RECORDED, reply)) found.push("order_recorded");
    if (input.hasOpenNewOrder && claims(ORDER_CANCELLED, reply)) found.push("order_cancelled");
  }
  return found;
}

const CORRECTIONS: Record<UnbackedClaim, string> = {
  booking_confirmed:
    'Tu as écrit que le rendez-vous était confirmé/réservé alors que "booking" était null : rien n\'a été enregistré. Si le prospect a confirmé un créneau précis de la liste, renseigne "booking" avec {"action":"book","date":"AAAA-MM-JJ","time":"HH:mm"} ; sinon ne dis PAS que c\'est confirmé et demande la date et l\'heure.',
  booking_cancelled:
    'Tu as écrit que le rendez-vous était annulé alors que "booking" était null : rien n\'a été annulé. Si le prospect veut annuler, renseigne "booking" avec {"action":"cancel"} ; sinon ne dis pas que c\'est annulé.',
  order_recorded:
    'Tu as écrit que la commande était enregistrée alors que "order" était null : rien n\'a été enregistré. Si le client a confirmé sa commande, renseigne "order" avec "create" ; sinon ne dis pas qu\'elle est enregistrée et demande ce qui manque.',
  order_cancelled:
    'Tu as écrit que la commande était annulée alors que "order" était null : rien n\'a été annulé. Si le client veut annuler, renseigne "order" avec {"action":"cancel"} ; sinon ne dis pas qu\'elle est annulée.',
  payment_confirmed:
    "Tu as écrit qu'un paiement était reçu ou confirmé. Tu ne peux JAMAIS confirmer un paiement : tu ne vois pas le compte de l'entreprise. Dis seulement que tu as bien reçu la photo ou le message, que l'équipe va vérifier le paiement et qu'elle reviendra vers le client.",
  debt_cleared:
    "Tu as écrit que le client ne doit plus rien ou que sa dette est réglée. Ne déclare jamais une dette réglée ni effacée : seul le responsable met le cahier de crédit à jour, après vérification. Donne seulement le montant indiqué dans « CAHIER DE CRÉDIT » (ou, s'il n'y a pas de compte relié, dis que le responsable va vérifier), et si le client dit avoir payé, dis que le responsable va vérifier.",
};

/** Texte ajouté au prompt pour la nouvelle tentative. */
export function buildClaimCorrection(found: UnbackedClaim[]): string {
  return `CORRECTION IMPORTANTE (ta réponse précédente était incohérente avec les actions réellement demandées) :\n${found.map((claim) => `- ${CORRECTIONS[claim]}`).join("\n")}\nRéponds de nouveau au dernier message du prospect, en respectant ces règles.`;
}

const NOTICES: Record<UnbackedClaim, string> = {
  booking_confirmed:
    "⚠️ Je n'ai pas pu enregistrer ce rendez-vous. Pouvez-vous me redonner la date et l'heure souhaitées ? / I couldn't record that appointment. Could you tell me the date and time again?",
  booking_cancelled:
    "⚠️ Ce rendez-vous n'a pas été annulé. Souhaitez-vous que je l'annule ? / That appointment has not been cancelled. Would you like me to cancel it?",
  order_recorded:
    "⚠️ Je n'ai pas pu enregistrer cette commande. Pouvez-vous me la confirmer à nouveau ? / I couldn't record that order. Could you confirm it again?",
  order_cancelled:
    "⚠️ Cette commande n'a pas été annulée. Souhaitez-vous que je l'annule ? / That order has not been cancelled. Would you like me to cancel it?",
  payment_confirmed:
    "⚠️ Je ne peux pas confirmer un paiement moi-même : l'équipe va le vérifier et vous répondre. / I can't confirm a payment myself: our team will check it and get back to you.",
  debt_cleared:
    "⚠️ Je ne peux pas confirmer l'état de votre compte moi-même : le responsable va vérifier et vous répondre. / I can't confirm your account balance myself: the manager will check and get back to you.",
};

/** Dernier recours si la nouvelle tentative contient encore une promesse non tenue : on le dit honnêtement. */
export function describeUnbackedClaims(found: UnbackedClaim[]): string {
  return found.map((claim) => NOTICES[claim]).join("\n");
}
