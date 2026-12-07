import { api } from "../../services/api.js";
import { $, $$, escapeHtml, showToast } from "../../utils/dom.js";
import { getState, setState } from "../../state/store.js";
import { APP_CONFIG } from "../../config.js";
import { applyPlatformSuspension } from "../suspension/suspension.js";
import { initLearning, loadLearning } from "./learning.js";
import { fillVoiceSettings, initVoiceSettings, readVoiceSettings, voiceSnapshot } from "./voice-settings.js";
import { initHoursSettings, fillHoursSettings, readHoursSettings, hoursSnapshot, validateHours, validateNegotiation } from "./hours-settings.js";
import { initShopLocation, fillShopLocation, readShopLocation, shopLocationSnapshot } from "./shop-location.js";
import { initTester } from "./tester.js";
import { confirmDialog } from "../../ui/confirm.js";
import { closeDrawer, isDrawerOpen, openDrawer } from "../../ui/drawer.js";
import { icon } from "../../ui/icons.js";

/**
 * Feature "Agent IA" : configuration de la base de connaissances
 * (prompt, champs de qualification) + testeur en direct (playground).
 */

function renderCustomQualificationFields(fields = []) {
  const container = $("#custom-qualification-fields");
  container.innerHTML = fields
    .filter((field) => !APP_CONFIG.standardQualificationFields.includes(field))
    .map((field) => {
      const label = field.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
      return `<label class="check-card"><input type="checkbox" class="custom-qualification-field" value="${escapeHtml(field)}" checked /><span>${escapeHtml(label)}</span></label>`;
    })
    .join("");
}

export async function loadSettings() {
  try {
    const { settings, platformSuspension, voice } = await api(`/organizations/${getState().organizationId}/ai-settings`);
    const qualificationFields = settings.qualificationFields || [];

    $("#global-ai-enabled").checked = settings.aiEnabled !== false;
    applyPlatformSuspension(platformSuspension);
    $("#agent-name").value = settings.agentName || "";
    $("#business-info").value = settings.businessInfo || "";
    $("#system-prompt").value = settings.systemPrompt || "";
    $("#welcome-message").value = settings.welcomeMessage || "";
    fillHoursSettings(settings);
    fillShopLocation(settings);
    fillVoiceSettings(settings, voice);

    $$('input[name="qualification-field"]').forEach((input) => {
      input.checked = qualificationFields.includes(input.value);
    });
    renderCustomQualificationFields(qualificationFields);
    markClean();
    refreshAgentChrome();
    loadFeatureStates();
    loadLearning();
  } catch (error) {
    showToast(error.message, "error");
  }
}

async function saveSettings(event) {
  event.preventDefault();
  if (!$("#agent-name").value.trim()) return focusInvalid("identity", "#agent-name", "Donnez un nom à votre agent.");
  if (!$("#system-prompt").value.trim()) return focusInvalid("behavior", "#system-prompt", "Les instructions de l'agent sont obligatoires.");
  if ($("#business-info").value.length > APP_CONFIG.businessInfoMaxLength) {
    return focusInvalid("knowledge", "#business-info", "Les informations sur votre activité dépassent 50 000 caractères. Raccourcissez le texte avant d’enregistrer ; votre saisie est conservée.");
  }
  const negotiationError = validateNegotiation();
  if (negotiationError) return focusInvalid("rules", negotiationError.selector, negotiationError.message);
  const hoursError = validateHours();
  if (hoursError) {
    return $("#tg-enabled").checked && !$("#tg-topic").value.trim()
      ? focusInvalid("rules", "#tg-topic", hoursError)
      : focusInvalid("hours", "#bh-rows", hoursError);
  }
  const saveButton = $("#save-agent");
  saveButton.disabled = true;
  saveButton.classList.add("is-loading");
  try {
    const standardFields = $$('input[name="qualification-field"]:checked').map((input) => input.value);
    const customFields = $$(".custom-qualification-field:checked").map((input) => input.value);
    const qualificationFields = [...new Set([...standardFields, ...customFields])];
    const aiEnabled = $("#global-ai-enabled").checked;

    await api(`/organizations/${getState().organizationId}/ai-settings`, {
      method: "PUT",
      body: JSON.stringify({
        aiEnabled,
        agentName: $("#agent-name").value,
        businessInfo: $("#business-info").value,
        systemPrompt: $("#system-prompt").value,
        welcomeMessage: $("#welcome-message").value,
        qualificationFields,
        ...readHoursSettings(),
        ...readShopLocation(),
        ...readVoiceSettings(),
      }),
    });
    markClean();
    refreshAgentChrome();
    document.dispatchEvent(new Event("brayano:onboarding-changed"));
    showToast(aiEnabled ? "Modifications enregistrées — agent actif" : "Modifications enregistrées — agent en pause", "success");
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    saveButton.disabled = false;
    saveButton.classList.remove("is-loading");
  }
}

function createQualificationField() {
  const input = $("#custom-qualification-field-input");
  const field = input.value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (!field) return;

  const existingFields = $$('input[name="qualification-field"], .custom-qualification-field').map((item) => item.value);
  if (existingFields.includes(field)) {
    showToast("Ce champ existe déjà.", "error");
    return;
  }

  renderCustomQualificationFields([...$$(".custom-qualification-field")].map((item) => item.value).concat(field));
  input.value = "";
  refreshAgentChrome();
  showToast("Champ ajouté et coché.", "success");
}

/* ------------------------------------------------------------------
   Refonte de la page : onglets, état, complétude, modèles, fonctions
------------------------------------------------------------------- */

export const TEMPLATES = {
  boutique: "Tu es l'assistant d'une boutique. Accueille chaque client chaleureusement, comprends ce qu'il cherche et recommande uniquement les produits du catalogue. Donne les prix exacts du catalogue. Si le client veut acheter, recueille le produit, la quantité, son nom et son adresse de livraison. Si une information manque, dis-le honnêtement et propose de passer la main à l'équipe. Réponds de façon courte, polie et claire.",
  salon: "Tu es l'assistante d'un salon de coiffure et de beauté. Présente les prestations et les tarifs indiqués dans les informations de l'entreprise. Aide le client à choisir un créneau parmi les horaires disponibles et confirme-le clairement. N'invente jamais un tarif, une durée ou une disponibilité. Reste chaleureuse, polie et concise.",
  clinique: "Tu es l'assistant d'accueil d'une clinique. Donne uniquement les informations pratiques (horaires, adresse, services listés) et aide à prendre rendez-vous. Ne donne jamais de conseil ni de diagnostic médical : en cas d'urgence ou de question de santé, invite le patient à appeler la clinique ou les urgences. Reste respectueux et discret.",
  restaurant: "Tu es l'assistant d'un restaurant / traiteur. Présente le menu, les prix et les horaires indiqués dans les informations de l'entreprise. Prends les réservations ou les commandes en demandant les informations nécessaires (nom, nombre de personnes ou plats, adresse si livraison). N'invente aucun plat ni aucun prix. Réponds simplement et aimablement.",
  services: "Tu es l'assistant d'une entreprise de services. Comprends le besoin du client, explique les services proposés d'après les informations de l'entreprise, puis recueille son nom, sa ville et son besoin pour que l'équipe le recontacte. N'annonce jamais un prix ou un délai qui n'est pas indiqué. Reste professionnel, clair et courtois.",
};

let cleanSnapshot = "";

function snapshot() {
  return JSON.stringify([
    $("#agent-name").value, $("#business-info").value, $("#system-prompt").value,
    $("#welcome-message").value, $("#global-ai-enabled").checked,
    $$('input[name="qualification-field"]:checked, .custom-qualification-field:checked').map((input) => input.value).sort(),
    hoursSnapshot(),
    shopLocationSnapshot(),
    voiceSnapshot(),
  ]);
}

/** Vrai si le formulaire a été modifié depuis le dernier chargement ou enregistrement. */
export function hasUnsavedAgentChanges() {
  return Boolean(cleanSnapshot) && snapshot() !== cleanSnapshot;
}

function markClean() {
  cleanSnapshot = snapshot();
  $("#agent-dirty").classList.add("hidden");
}

/**
 * L'utilisateur quitte la page sans enregistrer (ou sa session se termine) : il n'y a plus de modification en
 * attente. Les réglages enregistrés sont rechargés à la prochaine ouverture de la page.
 */
export function discardAgentChanges() {
  markClean();
}

function setActiveTab(tab) {
  $$(".agent-tab").forEach((button) => {
    const active = button.dataset.agentTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $$(".agent-pane").forEach((pane) => pane.classList.toggle("hidden", pane.dataset.agentPane !== tab));
  // Sur téléphone la barre d'onglets défile : l'onglet choisi reste visible.
  $(`.agent-tab[data-agent-tab="${tab}"]`)?.scrollIntoView({ block: "nearest", inline: "center" });
  // L'onglet « Apprentissage » est hors du formulaire principal : on cache alors le formulaire (sinon il reste une carte vide).
  $("#agent-form").classList.toggle("hidden", tab === "learning");
}

/** Le testeur est une colonne sur grand écran, un panneau à ouvrir sur les écrans plus petits. */
function testerIsPanel() {
  return window.matchMedia("(max-width: 1179px)").matches;
}

export function openTester() {
  if (testerIsPanel()) openDrawer($("#agent-tester"), { focus: "#agent-test-input" });
  else $("#agent-test-input")?.focus();
}

export function openAgentSection(tab, focusSelector) {
  setActiveTab(tab);
  if (!focusSelector) return;
  const target = $(focusSelector);
  if (target?.closest("#agent-tester")) openTester();
  else target?.focus();
}

function focusInvalid(tab, selector, message) {
  setActiveTab(tab);
  showToast(message, "error");
  $(selector).focus();
}

function initials(name) {
  const letters = String(name || "").trim().split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0].toUpperCase()).join("");
  return letters || "IA";
}

function refreshAgentChrome() {
  const name = $("#agent-name").value.trim();
  const toggle = $("#global-ai-enabled");

  $("#agent-hero-name").textContent = name || "Assistant";
  $("#agent-avatar").textContent = initials(name);

  const pill = $("#agent-hero-status");
  const suspended = toggle.disabled;
  pill.className = `agent-status-pill badge ${suspended ? "danger" : toggle.checked ? "success" : "warning"}`;
  pill.textContent = suspended ? "Suspendu" : toggle.checked ? "Actif" : "En pause";

  $$("[data-counter-for]").forEach((counter) => {
    const field = $(`#${counter.dataset.counterFor}`);
    const limit = field.id === "business-info" ? APP_CONFIG.businessInfoMaxLength : field.maxLength;
    const overLimit = field.value.length > limit;
    counter.textContent = `${field.value.length.toLocaleString("fr-FR")} / ${limit.toLocaleString("fr-FR")} caractères${overLimit ? " — limite dépassée" : ""}`;
    counter.classList.toggle("over-limit", overLimit);
    if (field.id === "business-info") field.setAttribute("aria-invalid", String(overLimit));
  });

  renderCompleteness();
  const dirty = snapshot() !== cleanSnapshot;
  $("#agent-dirty").classList.toggle("hidden", !dirty);
}

function renderCompleteness() {
  const name = $("#agent-name").value.trim();
  const checks = [
    { done: Boolean(name) && name.toLowerCase() !== "assistant", label: "Donnez un nom à votre agent", tab: "identity" },
    { done: $("#business-info").value.trim().length >= 150, label: "Décrivez votre entreprise (horaires, adresse, tarifs…)", tab: "knowledge" },
    { done: $("#system-prompt").value.trim().length >= 60, label: "Précisez les instructions de l'agent", tab: "behavior" },
    { done: $("#welcome-message").value.trim().length > 0, label: "Écrivez un message d'accueil", tab: "behavior" },
    { done: $$('input[name="qualification-field"]:checked, .custom-qualification-field:checked').length > 0, label: "Choisissez les informations à collecter", tab: "behavior" },
  ];
  const done = checks.filter((check) => check.done).length;
  const percent = Math.round((done / checks.length) * 100);
  $("#agent-score-label").textContent = `${done} / ${checks.length}`;
  $("#agent-meter").setAttribute("aria-valuenow", String(percent));
  $("#agent-meter-fill").style.width = `${percent}%`;
  const list = $("#agent-checklist");
  // Seul ce qui reste à faire est listé : une configuration terminée se résume en une ligne.
  const remaining = checks.filter((check) => !check.done);
  list.innerHTML = remaining.length
    ? remaining.map((check) => `<li><button type="button" data-check-tab="${check.tab}">${icon("circle-dot", "icon-sm")}<span>${escapeHtml(check.label)}</span>${icon("chevron-right", "icon-xs")}</button></li>`).join("")
    : `<li class="done">${icon("check-circle", "icon-sm")}<span>Tout est renseigné : votre agent a ce qu'il lui faut pour répondre.</span></li>`;
  $("#agent-meter").classList.toggle("success", !remaining.length);
  $$("[data-check-tab]", list).forEach((button) => {
    button.onclick = () => setActiveTab(button.dataset.checkTab);
  });
}

async function loadFeatureStates() {
  const base = `/organizations/${getState().organizationId}`;
  const setState_ = (id, text, on) => {
    const element = $(id);
    if (!element) return;
    element.textContent = text;
    element.className = `agent-feature-state badge ${on ? "success" : "neutral"}`;
  };
  const [products, appointments, orders] = await Promise.allSettled([
    api(`${base}/products`),
    api(`${base}/appointments/settings`),
    api(`${base}/orders/settings`),
  ]);
  if (products.status === "fulfilled") {
    const active = products.value.products.filter((product) => product.active).length;
    setState_("#feature-products-state", active ? `${active} produit${active > 1 ? "s" : ""}` : "Aucun produit", active > 0);
  } else setState_("#feature-products-state", "—", null);
  if (appointments.status === "fulfilled") setState_("#feature-appointments-state", appointments.value.settings.enabled ? "Activé" : "Désactivé", appointments.value.settings.enabled);
  else setState_("#feature-appointments-state", "—", null);
  if (orders.status === "fulfilled") setState_("#feature-orders-state", orders.value.settings.enabled ? "Activé" : "Désactivé", orders.value.settings.enabled);
  else setState_("#feature-orders-state", "—", null);
}

async function applyTemplate() {
  const select = $("#agent-template");
  const key = select.value;
  select.value = "";
  if (!key || !TEMPLATES[key]) return;
  const field = $("#system-prompt");
  if (field.value.trim() && !(await confirmDialog({ title: "Remplacer vos instructions ?", message: "Le modèle remplace le texte actuel des instructions. Rien n'est enregistré tant que vous ne cliquez pas sur « Enregistrer ».", confirmLabel: "Utiliser le modèle" }))) return;
  field.value = TEMPLATES[key];
  field.dispatchEvent(new Event("input", { bubbles: true }));
  showToast("Modèle appliqué. Adaptez-le puis enregistrez.", "success");
}

function initAgentChrome() {
  document.addEventListener("brayano:session-ended", discardAgentChanges);
  $("#agent-form").noValidate = true;
  $$(".agent-tab").forEach((button) => {
    button.onclick = () => setActiveTab(button.dataset.agentTab);
  });
  $$("[data-goto-view]").forEach((button) => {
    button.onclick = () => $(`.nav-item[data-view="${button.dataset.gotoView}"]`)?.click();
  });
  ["input", "change"].forEach((type) => $("#agent-view").addEventListener(type, (event) => {
    if (event.target.closest("#agent-form") || event.target.id === "global-ai-enabled") refreshAgentChrome();
  }));
  $("#agent-template").onchange = () => void applyTemplate();
  $("#agent-test-open").onclick = openTester;
  $("#agent-discard").onclick = async () => {
    await loadSettings();
    showToast("Modifications annulées.", "info");
  };
  // Le testeur ouvert en panneau se referme si l'écran s'élargit (il redevient une colonne).
  window.addEventListener("resize", () => {
    if (!testerIsPanel() && isDrawerOpen($("#agent-tester"))) void closeDrawer($("#agent-tester"), { force: true });
  });

  // Entrée dans le champ « site web » de l'assistant ne doit jamais enregistrer le formulaire.
  $("#ca-url").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      $("#ca-analyze").click();
    }
  });

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && !$("#agent-view").classList.contains("hidden")) {
      event.preventDefault();
      $("#agent-form").requestSubmit();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (cleanSnapshot && snapshot() !== cleanSnapshot) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

export function initAgent() {
  initAgentChrome();
  $("#agent-form").onsubmit = saveSettings;
  $("#save-agent").onclick = () => $("#agent-form").requestSubmit();
  $("#create-qualification-field").onclick = createQualificationField;
  $("#custom-qualification-field-input").onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      createQualificationField();
    }
  };
  initHoursSettings();
  initVoiceSettings();
  initShopLocation();
  initLearning();
  initTester();
}
