import { markAgentTested } from "../onboarding/onboarding.service.js";
import { loadAgendaPrompt, previewAiBooking } from "../appointments/appointments.service.js";
import { computeAutoStage, STAGE_LABELS } from "../conversations/stage.js";
import { formatAmount } from "../orders/order-logic.js";
import { loadOrderPrompt, previewAiOrder } from "../orders/orders.service.js";
import { buildProductDetailsMessage, buildProductImageCaption, resolveRequestedProductPhotos } from "../products/product-image-selection.js";
import { buildCatalogIndexSection, selectCatalogForPrompt } from "../products/catalog-search.js";
import { listProductsForAssistant } from "../products/products.service.js";
import { getOrCreateAiSettings } from "./ai-settings.service.js";
import { getAiOrchestrator } from "./ai.factory.js";
import type { AIChatMessage } from "./ai.types.js";
import { buildBusinessHoursPrompt } from "./business-hours.js";
import { buildClaimCorrection, describeUnbackedClaims, findUnbackedClaims } from "./claim-guard.js";
import { loadMemorySections } from "./memory.service.js";
import { classifyByCaption, describeMediaKindLabel, type MediaAnalysis, type MediaKind } from "./media-analysis.js";
import { buildNegotiationSection, buildSystemPrompt } from "./prompt.js";
import { loadNoticesSection } from "../owner-control/notices.js";
import { buildNegotiationInstruction, isNegotiationState, nextNegotiationOffer, startNegotiation, type NegotiationState, resolveDiscountLimit } from "./price-negotiation.js";
import { parsePriceAmount } from "../products/price-parsing.js";
import { decideWelcome } from "./welcome.js";
import type { WorkingHours } from "../appointments/availability.js";

export interface TesterSimulation {
  /** Rendez-vous fictif pris pendant ce test (permet de tester « déplacer » et « annuler »). */
  booking: { startsAt: string; endsAt: string } | null;
  /** Commande fictive enregistrée pendant ce test (permet de tester « annuler »). */
  order: { items: Array<{ quantity: number; name: string }>; total: number | null } | null;
  /** Négociation de prix en cours pendant ce test (même calcul que sur WhatsApp : paliers jusqu'au plancher). */
  negotiation: NegotiationState | null;
}

export interface TesterMedia {
  kind: "image" | "document";
  /** Sans fichier : « fait comme si » le client envoyait ce type de fichier. */
  simulatedKind?: MediaKind | undefined;
  mimeType?: string | undefined;
  dataBase64?: string | undefined;
  caption?: string | undefined;
}

export interface TesterInput {
  message: string;
  history: AIChatMessage[];
  simulation?: { booking?: TesterSimulation["booking"] | undefined; order?: TesterSimulation["order"] | undefined; negotiation?: unknown } | undefined;
  media?: TesterMedia | undefined;
}

export type TesterEffect = { type: "booking" | "order" | "photo" | "handoff" | "welcome" | "file" | "stage" | "claim" | "negotiation" | "missing"; label: string };

const ANALYZABLE = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

/**
 * Simule fidèlement ce que ferait l'assistant sur WhatsApp, SANS enregistrer de conversation, envoyer un message ni créer une commande ou un rendez-vous :
 * rendez-vous, commandes, photos, message d'accueil, horaires, passage de main.
 */
export async function simulateAssistantReply(organizationId: string, input: TesterInput, now = new Date()) {
  const settings = await getOrCreateAiSettings(organizationId);
  const effects: TesterEffect[] = [];
  const simulation: TesterSimulation = {
    booking: input.simulation?.booking ?? null,
    order: input.simulation?.order ?? null,
    negotiation: isNegotiationState(input.simulation?.negotiation) ? input.simulation.negotiation : null,
  };

  // Message d'accueil (premier échange uniquement).
  const previousReplies = input.history.filter((entry) => entry.role === "assistant").length;
  const welcome = decideWelcome({ welcomeMessage: settings.welcomeMessage, outboundCount: previousReplies, inboundText: input.message });
  if (welcome.welcome) effects.push({ type: "welcome", label: "Message d'accueil envoyé en premier" });
  if (welcome.welcome && welcome.welcomeOnly) {
    return { replies: [{ type: "text" as const, text: welcome.welcome }], effects, simulation, reply: welcome.welcome, qualificationStatus: "not_qualified", leadScore: 0, leadData: {}, nextAction: "continue", productId: "", productName: null };
  }

  // Fichier « reçu » : analyse réelle si un fichier est fourni, sinon simulée.
  let userText = input.message;
  if (input.media) {
    const isDocument = input.media.kind === "document";
    let analysis: MediaAnalysis | null = null;
    if (input.media.dataBase64 && input.media.mimeType && ANALYZABLE.has(input.media.mimeType)) {
      analysis = await getAiOrchestrator().analyzeMedia?.({ data: Buffer.from(input.media.dataBase64, "base64"), mimeType: input.media.mimeType, caption: input.media.caption }).catch(() => null) ?? null;
    }
    const kind: MediaKind = analysis?.kind ?? input.media.simulatedKind ?? classifyByCaption(input.media.caption, isDocument);
    const label = describeMediaKindLabel(kind, isDocument);
    userText = input.media.caption || (isDocument ? "[Document reçu]" : "[Photo reçue]");
    userText = `${userText}\n[Fichier reçu : ${label}${analysis?.summary ? ` — analyse automatique : ${analysis.summary}` : ""}. Tu ne peux pas vérifier ce fichier toi-même.]`;
    effects.push({ type: "file", label: kind === "payment_proof" ? "Fichier reçu : preuve de paiement probable → le propriétaire serait prévenu par email et la conversation signalée « à vérifier »" : `Fichier reçu : ${label} → le propriétaire serait prévenu par email` });
  }

  const products = await listProductsForAssistant(organizationId);
  const simulatedBooking = simulation.booking ? { startsAt: new Date(simulation.booking.startsAt), endsAt: new Date(simulation.booking.endsAt) } : null;
  const agenda = await loadAgendaPrompt(organizationId, now, "simulateur", { upcoming: simulatedBooking && simulatedBooking.startsAt > now ? simulatedBooking : null }).catch(() => null);
  const orderSection = await loadOrderPrompt(organizationId, "simulateur", { latest: simulation.order }).catch(() => null);
  const hoursSection = buildBusinessHoursPrompt(
    {
      enabled: settings.businessHoursEnabled,
      timezone: settings.businessTimezone,
      hours: (settings.businessHours && typeof settings.businessHours === "object" ? settings.businessHours : {}) as WorkingHours,
      closedMessage: settings.closedMessage,
    },
    now,
  );
  const memory = await loadMemorySections(organizationId, "dashboard-test", input.message);
  // Même choix des fiches que sur WhatsApp : celles qui correspondent à l'échange, le reste en index compact.
  const catalog = selectCatalogForPrompt(products, {
    queries: [{ text: userText, weight: 3 }, ...input.history.slice(-6).map((turn) => ({ text: turn.content, weight: 1 }))],
    pinnedIds: [simulation.negotiation?.productId],
  });
  const systemPrompt = buildSystemPrompt({
    ...settings,
    products: catalog.detailed,
    catalogIndexSection: buildCatalogIndexSection(catalog.others),
    agenda: agenda?.section ?? null,
    orders: orderSection,
    hoursSection,
    correctionsSection: memory.corrections,
    examplesSection: memory.examples,
    noticesSection: await loadNoticesSection(organizationId, now),
    welcomeSent: Boolean(welcome.welcome),
    negotiationSection: settings.negotiationEnabled ? buildNegotiationSection() : null,
  });
  const history: AIChatMessage[] = [...input.history, { role: "user", content: userText }];
  const orchestrator = getAiOrchestrator();
  let reply = await orchestrator.getReply(`dashboard-test-${organizationId}`, systemPrompt, history, { logRun: false });

  // Même garde-fou « promesses non tenues » que sur WhatsApp.
  const orderState = { hasRecentOrder: Boolean(simulation.order), hasOpenNewOrder: Boolean(simulation.order) };
  const check = (candidate: typeof reply) =>
    findUnbackedClaims({
      reply: candidate.reply,
      agendaEnabled: Boolean(agenda),
      ordersEnabled: Boolean(orderSection),
      booking: candidate.booking ?? null,
      order: candidate.order ?? null,
      hasUpcomingAppointment: Boolean(simulatedBooking),
      ...orderState,
    });
  let unbacked = check(reply);
  if (unbacked.length) {
    const retry = await orchestrator.getReply(`dashboard-test-${organizationId}`, `${systemPrompt}\n\n${buildClaimCorrection(unbacked)}`, history, { logRun: false });
    if (retry.intent !== "erreur_traitement") {
      reply = retry;
      unbacked = check(retry);
    }
  }

  // Négociation de prix : même règle que sur WhatsApp (whatsapp/incoming-message.ts). Le testeur n'a pas de photos
  // envoyées à retrouver : l'article vient de ce que l'IA dit être en discussion, sinon de la négociation déjà ouverte.
  if (settings.negotiationEnabled && reply.wantsDiscount) {
    const existing = simulation.negotiation;
    const candidates = [reply.discussedProductId, reply.productId, existing?.productId];
    const productId = candidates.find((candidate): candidate is string => Boolean(candidate)) ?? null;
    const product = productId ? products.find((item) => item.id === productId) : null;
    const basePrice = product ? parsePriceAmount(product.price) : null;
    if (product && basePrice) {
      const baseState = existing && existing.productId === product.id ? existing : startNegotiation(product.id, basePrice, resolveDiscountLimit(settings));
      const offer = nextNegotiationOffer(baseState);
      simulation.negotiation = offer.state;
      const retry = await orchestrator.getReply(`dashboard-test-${organizationId}`, `${systemPrompt}\n\n${buildNegotiationInstruction(offer.price, offer.isFinal, product.name)}`, history, { logRun: false });
      if (retry.intent !== "erreur_traitement") {
        reply = retry;
        unbacked = check(retry);
      }
      effects.push({ type: "negotiation", label: `Remise calculée par le serveur sur « ${product.name} » : ${formatAmount(offer.price)} (tour ${offer.state.round}/3${offer.isFinal ? ", dernier prix" : ""})` });
    } else {
      effects.push({ type: "negotiation", label: "Le client demande une remise, mais l'assistant n'a pas identifié l'article : aucun prix réduit calculé" });
    }
  }

  // Photos de produits.
  const requestText = input.media ? input.media.caption ?? "" : input.message;
  const photoProducts = resolveRequestedProductPhotos({ message: requestText, productId: reply.productId, productIds: reply.productIds, products });
  const selectedProduct = photoProducts.length === 1 ? photoProducts[0]! : null;
  let text = selectedProduct ? buildProductDetailsMessage(reply.reply, selectedProduct) : reply.reply;

  const apply = (outcome: { appendToReply: string | null; replaceReply: string | null }) => {
    if (outcome.replaceReply) text = outcome.replaceReply;
    else if (outcome.appendToReply) text = `${text}\n\n${outcome.appendToReply}`;
  };

  let converted = false;
  if (agenda && reply.booking) {
    const preview = await previewAiBooking(agenda, reply.booking, simulatedBooking && simulatedBooking.startsAt > now ? simulatedBooking : null, now);
    apply(preview.outcome);
    if (preview.decision.kind === "book" || preview.decision.kind === "reschedule") {
      simulation.booking = { startsAt: preview.decision.startsAt.toISOString(), endsAt: preview.decision.endsAt.toISOString() };
      converted = true;
      effects.push({ type: "booking", label: `${preview.decision.kind === "book" ? "Rendez-vous qui serait réservé" : "Rendez-vous qui serait déplacé"} : ${preview.label} (le propriétaire serait prévenu par email)` });
    } else if (preview.decision.kind === "cancel") {
      simulation.booking = null;
      effects.push({ type: "booking", label: "Rendez-vous qui serait annulé (le propriétaire serait prévenu par email)" });
    } else {
      effects.push({ type: "booking", label: `Aucun rendez-vous enregistré : ${preview.decision.kind === "unavailable" ? "créneau indisponible, l'assistant propose d'autres horaires" : preview.decision.kind === "nothing_to_cancel" ? "rien à annuler" : preview.decision.kind === "already_booked" ? "déjà réservé" : "date ou heure à préciser"}` });
    }
  }
  if (orderSection && reply.order) {
    const preview = await previewAiOrder(reply.order, organizationId, simulation.order);
    apply(preview.outcome);
    if (preview.decision.kind === "create" && preview.order) {
      simulation.order = { items: preview.order.items, total: preview.order.total };
      converted = true;
      effects.push({ type: "order", label: `Commande qui serait enregistrée : ${preview.order.items.map((line) => `${line.quantity} × ${line.name}`).join(", ")}${preview.order.total !== null ? ` — ${formatAmount(preview.order.total)}` : ""}, livraison : ${preview.order.address} (le propriétaire serait prévenu par email)` });
    } else if (preview.decision.kind === "cancel") {
      simulation.order = null;
      effects.push({ type: "order", label: "Commande qui serait annulée (le propriétaire serait prévenu par email)" });
    } else {
      const reasons: Record<string, string> = { missing: "il manque une information (adresse ou nom)", unknown_product: "produit absent du catalogue", out_of_stock: "article en rupture de stock", nothing_to_cancel: "aucune commande à annuler", cancel_too_late: "commande déjà confirmée : le propriétaire serait prévenu", already_created: "déjà enregistrée" };
      effects.push({ type: "order", label: `Aucune commande enregistrée : ${reasons[preview.decision.kind] ?? preview.decision.kind}` });
    }
  }
  if (unbacked.length) {
    text = `${text}\n\n${describeUnbackedClaims(unbacked)}`;
    effects.push({ type: "claim", label: "L'assistant a annoncé une action qu'il n'a pas pu faire : un avertissement est ajouté pour le client" });
  }
  if (reply.missingInfo) effects.push({ type: "missing", label: `Information manquante signalée : « ${reply.missingInfo} » (elle apparaîtrait dans vos statistiques, pour la compléter)` });
  if (reply.needsHuman) effects.push({ type: "handoff", label: "L'assistant passe la main : le propriétaire serait prévenu par email et l'IA se mettrait en pause pour ce client" });

  const stage = computeAutoStage("NEW", false, { intent: reply.intent, qualificationStatus: reply.qualificationStatus.toUpperCase() as "NOT_QUALIFIED" | "QUALIFYING" | "QUALIFIED", leadScore: reply.leadScore, converted, handoff: reply.needsHuman });
  if (stage !== "NEW") effects.push({ type: "stage", label: `Étiquette du client : ${STAGE_LABELS[stage]}` });
  if (photoProducts.length) effects.push({ type: "photo", label: `Photo${photoProducts.length > 1 ? "s" : ""} envoyée${photoProducts.length > 1 ? "s" : ""} : ${photoProducts.map((product) => product.name).join(", ")}` });

  const replies: Array<{ type: "text"; text: string } | { type: "image"; imageUrl: string; caption: string }> = [];
  if (welcome.welcome) replies.push({ type: "text", text: welcome.welcome });
  replies.push({ type: "text", text });
  for (const product of photoProducts) replies.push({ type: "image", imageUrl: product.imageUrl, caption: buildProductImageCaption(product) });

  if (reply.intent !== "erreur_traitement" && text.trim()) {
    await markAgentTested(settings).catch(() => console.warn("Progression du démarrage non enregistrée ; le test reste disponible."));
  }

  return {
    replies,
    effects,
    simulation,
    // Champs historiques (anciens clients du tableau de bord).
    reply: text,
    qualificationStatus: reply.qualificationStatus,
    leadScore: reply.leadScore,
    leadData: reply.leadData,
    nextAction: reply.nextAction,
    productId: reply.productId,
    productName: products.find((product) => product.id === reply.productId)?.name ?? null,
  };
}
