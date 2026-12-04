import { describe, expect, it } from "vitest";
import { buildCatalogIndexSection } from "../products/catalog-search.js";
import { buildSystemPrompt } from "../ai/prompt.js";
import { isOwnChat } from "../whatsapp/outgoing-detection.js";
import { buildInterpreterPrompt, isHelpRequest, normalizePrice, parseInterpretation } from "./commands.js";
import { isReportDue } from "./daily-report.job.js";
import { buildNoticesSection, formatDay, isNoticeActive } from "./notices.js";
import { buildReportText, type ReportData } from "./report.js";

describe("pilotage par WhatsApp : lecture de la réponse de l'IA", () => {
  it("garde les actions valides et ignore une par une celles qui sont mal formées", () => {
    const raw = '```json\n{"actions":[{"type":"set_stock","productId":"p1","available":false},{"type":"set_price","productId":"p2"},{"type":"inconnue"},{"type":"report","days":7}],"message":null}\n```';
    expect(parseInterpretation(raw)).toEqual({
      actions: [{ type: "set_stock", productId: "p1", available: false }, { type: "report", days: 7 }],
      message: null,
    });
  });

  it("un nombre de jours inattendu devient « aujourd'hui », et cinq actions au plus", () => {
    const actions = Array.from({ length: 8 }, () => ({ type: "report", days: 3 }));
    const parsed = parseInterpretation(JSON.stringify({ actions, message: "  " }));
    expect(parsed?.actions).toHaveLength(5);
    expect(parsed?.actions[0]).toEqual({ type: "report", days: 1 });
    expect(parsed?.message).toBeNull();
  });

  it("une réponse illisible n'est pas interprétée", () => {
    expect(parseInterpretation("Désolé, je ne peux pas.")).toBeNull();
  });

  it("reconnaît « aide » sans appeler l'IA", () => {
    expect(isHelpRequest("Aide")).toBe(true);
    expect(isHelpRequest("menu !")).toBe(true);
    expect(isHelpRequest("aide moi à changer le prix")).toBe(false);
  });

  it("met un prix au format habituel, garde un prix écrit avec des mots", () => {
    expect(normalizePrice("15000")).toBe("15 000 FCFA");
    expect(normalizePrice("15.000 f")).toBe("15 000 FCFA");
    expect(normalizePrice("12 500 FCFA")).toBe("12 500 FCFA");
    expect(normalizePrice("à partir de 5000 F")).toBe("à partir de 5000 F");
    expect(normalizePrice("gratuit")).toBeNull();
  });

  it("le prompt donne la date du jour, les articles avec leurs identifiants et les questions du dernier bilan", () => {
    const prompt = buildInterpreterPrompt({
      today: "2026-12-04",
      agentEnabled: true,
      products: [{ id: "p-robe", name: "Robe rouge", price: "12 000 FCFA", category: "Robes", outOfStock: true }],
      notices: [],
      questions: [{ n: 1, question: "Vous livrez à Kribi ?", missing: "livraison à Kribi" }],
    });
    expect(prompt).toContain("vendredi 4 décembre (2026-12-04)");
    expect(prompt).toContain('"id":"p-robe"');
    expect(prompt).toContain('"enRupture":true');
    expect(prompt).toContain("1. « Vous livrez à Kribi ? »");
    expect(prompt).toContain("« demain » = 2026-12-05");
  });
});

describe("annonces du moment", () => {
  it("une annonce reste valable jusqu'à son dernier jour inclus", () => {
    expect(isNoticeActive({ endsOn: "2026-12-06" }, "2026-12-06")).toBe(true);
    expect(isNoticeActive({ endsOn: "2026-12-06" }, "2026-12-07")).toBe(false);
    expect(isNoticeActive({ endsOn: null }, "2030-01-01")).toBe(true);
  });

  it("entre dans le prompt de l'agent avec sa date de fin", () => {
    const section = buildNoticesSection([{ text: "Promotion : -20 % sur tout.", endsOn: "2026-12-06" }]);
    expect(section).toContain("ANNONCES DU MOMENT");
    expect(section).toContain("Promotion : -20 % sur tout. (valable jusqu'au dimanche 6 décembre inclus)");
    expect(buildNoticesSection([])).toBeNull();
    const prompt = buildSystemPrompt({ agentName: "Awa", businessInfo: "Boutique", systemPrompt: "", noticesSection: section });
    expect(prompt).toContain("Promotion : -20 % sur tout.");
  });

  it("écrit les jours en toutes lettres", () => {
    expect(formatDay("2026-12-04")).toBe("vendredi 4 décembre");
  });
});

describe("articles en rupture", () => {
  it("l'agent voit la rupture dans les fiches détaillées et dans l'index", () => {
    const prompt = buildSystemPrompt({
      agentName: "Awa",
      businessInfo: null,
      systemPrompt: "",
      products: [{ id: "p1", name: "Robe rouge", description: "Coton", category: null, price: "12 000", imageUrl: null, outOfStock: true }],
    });
    expect(prompt).toContain('"enRupture":true');
    expect(prompt).toContain("n’enregistre aucune commande pour lui");
    expect(buildCatalogIndexSection([{ id: "p2", name: "Sac", description: "", category: "Sacs", price: "5 000", outOfStock: true }])).toContain("Sac (5 000, EN RUPTURE)");
  });
});

describe("discussion « Moi »", () => {
  const user = { id: "237690000001:12@s.whatsapp.net", lid: "123456789:12@lid" };
  it("reconnaît le numéro de l'entreprise, par son numéro ou son identifiant lid", () => {
    expect(isOwnChat({ remoteJid: "237690000001@s.whatsapp.net" }, user)).toBe(true);
    expect(isOwnChat({ remoteJid: "123456789@lid", remoteJidAlt: null }, user)).toBe(true);
    expect(isOwnChat({ remoteJid: "237655000002@s.whatsapp.net" }, user)).toBe(false);
    expect(isOwnChat({ remoteJid: "237690000001-123@g.us" }, user)).toBe(false);
    expect(isOwnChat({ remoteJid: "237690000001@s.whatsapp.net" }, null)).toBe(false);
  });
});

describe("bilan du soir", () => {
  it("part une fois par jour, à l'heure choisie, avec 3 heures de rattrapage", () => {
    expect(isReportDue({ hour: 20, localTime: "19:55", today: "2026-12-04", lastDay: null })).toBe(false);
    expect(isReportDue({ hour: 20, localTime: "20:00", today: "2026-12-04", lastDay: "2026-12-03" })).toBe(true);
    expect(isReportDue({ hour: 20, localTime: "22:59", today: "2026-12-04", lastDay: null })).toBe(true);
    expect(isReportDue({ hour: 20, localTime: "23:00", today: "2026-12-04", lastDay: null })).toBe(false);
    expect(isReportDue({ hour: 20, localTime: "21:00", today: "2026-12-04", lastDay: "2026-12-04" })).toBe(false);
  });

  const base: ReportData = {
    days: 1,
    today: "2026-12-04",
    organizationName: "Boutique Awa",
    waitingForYou: 0,
    appointmentsTomorrow: 0,
    stats: {
      conversations: { started: 0, total: 10 },
      messages: { fromClients: 0, byAssistant: 0, byTeam: 0, assistantShare: null },
      orders: { count: 0, revenue: 0, paidRevenue: 0, unpaid: 0 },
      appointments: 0,
      pending: { newOrders: 0, unpaidOrders: 0, appointmentsToday: 0 },
      conversion: { activeConversations: 0, converted: 0, rate: null },
      topProducts: [],
      unanswered: { count: 0, items: [] },
    },
  };

  it("une journée calme tient en quelques lignes", () => {
    const text = buildReportText(base);
    expect(text).toContain("📊 *Bilan du vendredi 4 décembre*");
    expect(text).toContain("Journée calme : aucun client n'a écrit aujourd'hui.");
    expect(text).not.toContain("À faire");
  });

  it("une journée chargée : chiffres réels, choses à faire et questions numérotées", () => {
    const text = buildReportText({
      ...base,
      waitingForYou: 2,
      appointmentsTomorrow: 3,
      stats: {
        ...base.stats,
        conversations: { started: 5, total: 40 },
        messages: { fromClients: 60, byAssistant: 41, byTeam: 3, assistantShare: 93 },
        orders: { count: 4, revenue: 58000, paidRevenue: 20000, unpaid: 2 },
        appointments: 2,
        pending: { newOrders: 3, unpaidOrders: 2, appointmentsToday: 1 },
        conversion: { activeConversations: 12, converted: 4, rate: 33 },
        topProducts: [{ productId: "p1", name: "Robe rouge", interested: 6, photos: 4, ordered: 2 }],
        unanswered: { count: 1, items: [{ messageId: "m", conversationId: "c", at: "", contact: "Paul", missing: "délai de livraison à Bafoussam", question: "Vous livrez à Bafoussam ?" }] },
      },
    });
    expect(text).toContain("💬 *12 clients* vous ont écrit (dont 5 nouveaux). Votre agent a répondu *41 fois*.");
    expect(text).toContain("🛍️ *4 commandes* : 58 000 FCFA (20 000 FCFA déjà payés)");
    expect(text).toContain("📅 *2 rendez-vous* pris aujourd'hui");
    expect(text).toContain("⭐ Le plus demandé : Robe rouge (6 clients)");
    expect(text).toContain("🙋 2 clients attendent une réponse de votre part");
    expect(text).toContain("📦 3 nouvelles commandes à traiter");
    expect(text).toContain("📅 Demain : 3 rendez-vous");
    expect(text).toContain("1. « Vous livrez à Bafoussam ? » — Paul (il manquait : délai de livraison à Bafoussam)");
    expect(text).toContain("Répondez par exemple « 1 : la livraison coûte 1 000 F à Douala »");
  });
});
