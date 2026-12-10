import { describe, expect, it } from "vitest";
import {
  applyCreditChange,
  type CreditBalanceState,
  type CreditContactState,
  type CreditReminderCustomer,
  type CreditReminderSettings,
  isPermanentBlocker,
  nextReminderDay,
  normalizeName,
  parseAmount,
  reminderDecision,
} from "./credit-rules.js";
import { buildReminderText, cleanInlineText } from "./credit-templates.js";

const TZ = "Africa/Douala";
/** Mercredi 10 décembre 2026, 10 h à Douala. */
const NOW = new Date("2026-12-10T09:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 3600_000);

describe("montants et noms", () => {
  it("lit les montants écrits ou dictés", () => {
    expect(parseAmount("12 000")).toBe(12000);
    expect(parseAmount("12000f")).toBe(12000);
    expect(parseAmount("12.000 FCFA")).toBe(12000);
    expect(parseAmount("12k")).toBe(12000);
    expect(parseAmount("1,5k")).toBe(1500);
    expect(parseAmount("2 millions")).toBe(2_000_000);
    expect(parseAmount("12 000 francs")).toBe(12000);
  });

  it("refuse ce qui n'est pas un montant plausible", () => {
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount("0")).toBeNull();
    expect(parseAmount("-500")).toBeNull();
    expect(parseAmount("12,5")).toBeNull();
    expect(parseAmount("999999999999")).toBeNull();
  });

  it("compare les noms sans accents ni casse", () => {
    expect(normalizeName("  Hélène   MBALLA ")).toBe("helene mballa");
    expect(normalizeName("Jean-Paul")).toBe("jean paul");
  });
});

const EMPTY: CreditBalanceState = { balance: 0, owingSince: null, dueOn: null, reminderCount: 0, maxReachedAt: null, paymentClaimedAt: null, lastPaymentAt: null };

describe("solde et cycle de relance", () => {
  it("une dette sur un solde nul ouvre un nouveau cycle", () => {
    const old = { ...EMPTY, reminderCount: 3, maxReachedAt: daysAgo(30), paymentClaimedAt: daysAgo(20) };
    const next = applyCreditChange(old, { kind: "DEBT", amount: 12000, dueOn: "2026-12-20" }, NOW);
    expect(next).toMatchObject({ balance: 12000, owingSince: NOW, dueOn: "2026-12-20", reminderCount: 0, maxReachedAt: null, paymentClaimedAt: null });
  });

  it("une dette de plus garde le cycle en cours", () => {
    const owing = { ...EMPTY, balance: 5000, owingSince: daysAgo(10), reminderCount: 2 };
    const next = applyCreditChange(owing, { kind: "DEBT", amount: 3000 }, NOW);
    expect(next).toMatchObject({ balance: 8000, owingSince: daysAgo(10), reminderCount: 2 });
  });

  it("un paiement partiel efface « dit avoir payé » et note la date", () => {
    const owing = { ...EMPTY, balance: 12000, owingSince: daysAgo(10), paymentClaimedAt: daysAgo(1) };
    expect(applyCreditChange(owing, { kind: "PAYMENT", amount: 5000 }, NOW)).toMatchObject({ balance: 7000, paymentClaimedAt: null, lastPaymentAt: NOW });
  });

  it("annuler le paiement qui soldait la dette reprend le cycle là où il était", () => {
    const owing = { ...EMPTY, balance: 12000, owingSince: daysAgo(30), dueOn: "2026-11-30", reminderCount: 3, maxReachedAt: daysAgo(2) };
    const paid = applyCreditChange(owing, { kind: "PAYMENT", amount: 12000 }, NOW);
    expect(paid.balance).toBe(0);
    const undone = applyCreditChange(paid, { kind: "VOID_PAYMENT", amount: 12000 }, NOW);
    expect(undone).toMatchObject({ balance: 12000, owingSince: daysAgo(30), dueOn: "2026-11-30", reminderCount: 3, maxReachedAt: daysAgo(2) });
  });

  it("annuler la dette jusqu'à zéro efface la déclaration de paiement", () => {
    const owing = { ...EMPTY, balance: 5000, owingSince: daysAgo(3), paymentClaimedAt: daysAgo(1) };
    expect(applyCreditChange(owing, { kind: "VOID_DEBT", amount: 5000 }, NOW)).toMatchObject({ balance: 0, paymentClaimedAt: null });
  });
});

const SETTINGS: CreditReminderSettings = { remindersEnabled: true, firstReminderAfterDays: 7, repeatEveryDays: 7, maxReminders: 3, skipSundays: true };
const CUSTOMER: CreditReminderCustomer & { phone: string | null } = {
  balance: 12000,
  owingSince: daysAgo(8),
  dueOn: null,
  remindersPaused: false,
  reminderCount: 0,
  lastReminderAt: null,
  paymentClaimedAt: null,
  lastPaymentAt: null,
  phone: "237699001122",
};
const CONTACT: CreditContactState = { jid: "237699001122@s.whatsapp.net", optedOut: false, ignored: false, manager: false, hasWritten: true, lastMessageAt: daysAgo(5) };

describe("quand relancer", () => {
  it("premier rappel N jours après le début de la dette, ou à l'échéance", () => {
    expect(nextReminderDay(CUSTOMER, SETTINGS, TZ)).toBe("2026-12-09");
    expect(nextReminderDay({ ...CUSTOMER, dueOn: "2026-12-15" }, SETTINGS, TZ)).toBe("2026-12-15");
    expect(reminderDecision(CUSTOMER, SETTINGS, CONTACT, NOW, TZ)).toEqual({ due: true, reason: null, nextOn: "2026-12-09" });
  });

  it("rappels suivants espacés, et un paiement partiel repousse le prochain", () => {
    const reminded = { ...CUSTOMER, reminderCount: 1, lastReminderAt: daysAgo(3) };
    expect(nextReminderDay(reminded, SETTINGS, TZ)).toBe("2026-12-14");
    expect(nextReminderDay({ ...reminded, lastPaymentAt: daysAgo(1) }, SETTINGS, TZ)).toBe("2026-12-16");
    expect(nextReminderDay({ ...CUSTOMER, lastPaymentAt: daysAgo(1) }, SETTINGS, TZ)).toBe("2026-12-16");
  });

  it("donne la raison quand rien ne part", () => {
    const decide = (customer: Partial<typeof CUSTOMER>, contact: CreditContactState | null = CONTACT, settings = SETTINGS, now = NOW) =>
      reminderDecision({ ...CUSTOMER, ...customer }, settings, contact, now, TZ).reason;
    expect(decide({ balance: 0 })).toBe("settled");
    expect(decide({ remindersPaused: true })).toBe("paused");
    expect(decide({ reminderCount: 3, lastReminderAt: daysAgo(10) })).toBe("max_reached");
    expect(decide({ paymentClaimedAt: daysAgo(2) })).toBe("claimed");
    expect(decide({ paymentClaimedAt: daysAgo(8) })).toBeNull();
    expect(decide({ phone: null }, null)).toBe("no_phone");
    expect(decide({}, null)).toBe("not_linked");
    expect(decide({}, { ...CONTACT, optedOut: true })).toBe("opted_out");
    expect(decide({}, { ...CONTACT, ignored: true })).toBe("ignored");
    expect(decide({}, { ...CONTACT, manager: true })).toBe("manager");
    expect(decide({}, { ...CONTACT, jid: "12345@lid" })).toBe("hidden_number");
    expect(decide({}, { ...CONTACT, hasWritten: false })).toBe("never_wrote");
    expect(decide({}, CONTACT, { ...SETTINGS, remindersEnabled: false })).toBe("disabled");
    expect(decide({ owingSince: daysAgo(2) })).toBe("not_yet");
    expect(decide({}, { ...CONTACT, lastMessageAt: new Date(NOW.getTime() - 3600_000) })).toBe("recent_conversation");
    expect(decide({}, { ...CONTACT, handedOver: true })).toBe("handed_over");
    expect(decide({}, CONTACT, SETTINGS, new Date("2026-12-13T09:00:00Z"))).toBe("sunday");
    expect(decide({}, CONTACT, { ...SETTINGS, skipSundays: false }, new Date("2026-12-13T09:00:00Z"))).toBeNull();
  });

  it("distingue les blocages durables", () => {
    expect(isPermanentBlocker("never_wrote")).toBe(true);
    expect(isPermanentBlocker("not_yet")).toBe(false);
    expect(isPermanentBlocker(null)).toBe(false);
  });
});

describe("textes des rappels", () => {
  it("poli, sans le nom du client, montant au format FCFA, texte différent à chaque rappel", () => {
    const first = buildReminderText({ language: "fr", business: "Boutique *Awa*", amount: 12000, dueOn: "2026-12-20", number: 1 });
    expect(first).toContain("*Boutique Awa*");
    expect(first).toContain("12 000 FCFA");
    expect(first).toContain("20 décembre");
    const second = buildReminderText({ language: "fr", business: "Boutique Awa", amount: 12000, dueOn: null, number: 2 });
    expect(second).not.toBe(first);
    expect(buildReminderText({ language: "fr", business: "B", amount: 1, dueOn: null, number: 4 })).toBe(buildReminderText({ language: "fr", business: "B", amount: 1, dueOn: null, number: 1 }));
  });

  it("existe en anglais et en pidgin", () => {
    expect(buildReminderText({ language: "en", business: "Awa", amount: 5000, dueOn: null, number: 1 })).toMatch(/^Hello/);
    expect(buildReminderText({ language: "pcm", business: "Awa", amount: 5000, dueOn: null, number: 1 })).toContain("remain for pay");
  });

  it("nettoie le nom de l'entreprise sans couper un émoji", () => {
    expect(cleanInlineText("Awa\n~Shop~", 60)).toBe("Awa Shop");
    expect(cleanInlineText("😀😀😀😀", 3)).toBe("😀😀…");
  });
});

describe("section du prompt", () => {
  it("rien si l'entreprise n'a pas de cahier ; prudence si le numéro n'est relié à aucune fiche", async () => {
    const { buildCreditPromptSection } = await import("./credit-templates.js");
    expect(buildCreditPromptSection(null)).toBeNull();
    expect(buildCreditPromptSection({ found: false })).toContain("ne dis jamais qu'il ne doit rien");
    const owing = buildCreditPromptSection({ found: true, balance: 7000, dueOn: "2026-12-20", lastPayment: { amount: 5000, occurredOn: "2026-12-05" } })!;
    expect(owing).toContain("doit actuellement 7 000 FCFA");
    expect(owing).toContain("20 décembre 2026");
    expect(owing).toContain("5 000 FCFA le 5 décembre 2026");
    expect(owing).toContain('"debtPaymentClaimed": true');
    expect(buildCreditPromptSection({ found: true, balance: 0, dueOn: null, lastPayment: null })).toContain("il ne doit rien en ce moment");
  });
});
