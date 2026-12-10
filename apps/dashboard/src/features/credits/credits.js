import { api } from "../../services/api.js";
import { $, $$, debounce, escapeHtml, showToast } from "../../utils/dom.js";
import { getState } from "../../state/store.js";
import { formatMoney, formatNumber } from "../../utils/format.js";
import { downloadCsv, neutralizeFormula } from "../../utils/csv.js";
import { avatarMarkup } from "../../ui/avatar.js";
import { confirmDialog } from "../../ui/confirm.js";
import { closeDrawer, isDrawerOpen, openDrawer } from "../../ui/drawer.js";
import { icon } from "../../ui/icons.js";
import { isAgentRole } from "../navigation/roles.js";

/**
 * Cahier de crédit : qui doit combien, fiche client (lignes du cahier, rappels), réglages des rappels automatiques.
 * Les montants et l'état des rappels viennent du serveur ; la page ne calcule rien elle-même.
 */

let data = null;
let filter = "owing";
let searchText = "";
/** Numéro de la dernière liste demandée : une réponse plus ancienne arrivée en retard est ignorée. */
let listRequest = 0;
/** Fiche ouverte et numéro de la dernière demande : une réponse pour une autre fiche n'écrase jamais celle affichée. */
let openId = null;
let detailRequest = 0;
/** Une écriture est en cours (ligne, réglage, rappel) : la suivante attend. */
let busy = false;
/** Réglages modifiés sans être enregistrés, pour cette entreprise : un rechargement ne les écrase pas. */
let settingsDirtyOrg = null;

const orgId = () => getState().organizationId;
const base = () => `/organizations/${orgId()}/credits`;
const BUSY_TEXT = "Enregistrement en cours : réessayez dans un instant.";

function formatDay(day) {
  if (!day) return "";
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
}
function formatDate(value) {
  return value ? new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "";
}
const LANGUAGES = { fr: "Français", en: "Anglais", pcm: "Pidgin" };

async function guarded(task) {
  if (busy) {
    showToast(BUSY_TEXT, "info");
    return null;
  }
  busy = true;
  try {
    return await task();
  } catch (error) {
    showToast(error.message || "Impossible d'enregistrer.", "error");
    return null;
  } finally {
    busy = false;
  }
}

/* ----------------------------------------------------------------- liste */

function flagsMarkup(customer) {
  const flags = [];
  if (customer.paymentClaimedAt) flags.push(`<span class="badge warning">${icon("hand-coins", "icon-sm")}Dit avoir payé</span>`);
  if (customer.maxReachedAt) flags.push(`<span class="badge danger">${icon("phone", "icon-sm")}À appeler</span>`);
  if (customer.balance > 0 && customer.reminder.label && !customer.paymentClaimedAt && !customer.maxReachedAt) {
    flags.push(`<span class="badge neutral">${escapeHtml(customer.reminder.label)}</span>`);
  }
  if (customer.balance > 0 && customer.reminder.due) flags.push(`<span class="badge info">Rappel prévu</span>`);
  return flags.length ? `<span class="credit-flags">${flags.join("")}</span>` : "";
}

function rowMarkup(customer) {
  const since = customer.balance > 0 && customer.owingSince ? `depuis le ${formatDate(customer.owingSince).replace(/ à .*/, "")}` : "";
  const sub = [customer.phoneDisplay, since, customer.dueOn && customer.balance > 0 ? `promis pour le ${formatDay(customer.dueOn)}` : ""].filter(Boolean).join(" · ");
  return `
    <button type="button" class="card credit-row" data-credit="${escapeHtml(customer.id)}">
      ${avatarMarkup(customer.name, { seed: customer.phone || customer.name })}
      <span class="credit-row-who"><strong>${escapeHtml(customer.name)}</strong><small>${escapeHtml(sub || "Pas de numéro")}</small>${flagsMarkup(customer)}</span>
      <span class="credit-row-amount num ${customer.balance > 0 ? "" : "zero"}">${customer.balance > 0 ? escapeHtml(formatMoney(customer.balance)) : "Ne doit rien"}</span>
    </button>`;
}

function renderSummary() {
  const totals = data?.totals;
  if (!totals || !totals.customers) {
    $("#credits-summary").innerHTML = "";
    return;
  }
  const tile = (iconName, tone, label, value, hint, target) => `
    <button type="button" class="card summary-tile" data-credits-summary="${target}">
      <span class="icon-tile ${tone}">${icon(iconName)}</span>
      <span class="summary-text"><small>${escapeHtml(label)}</small><strong>${escapeHtml(value)}</strong><span>${escapeHtml(hint)}</span></span>
    </button>`;
  $("#credits-summary").innerHTML = [
    tile("wallet", "primary-tile", "On vous doit", formatMoney(totals.owed), `${formatNumber(totals.customersOwing)} client${totals.customersOwing > 1 ? "s" : ""}`, "owing"),
    tile("phone", "warning", "À appeler", formatNumber(totals.toCall), "tous les rappels envoyés, sans paiement", "to_call"),
    tile("hand-coins", "success", "Disent avoir payé", formatNumber(totals.claimed), "à vérifier puis noter", "claimed"),
  ].join("");
  $$("[data-credits-summary]").forEach((button) => {
    button.onclick = () => setFilter(button.dataset.creditsSummary);
  });
}

function renderList() {
  const container = $("#credits-list");
  const customers = data?.customers ?? [];
  $("#credits-count").textContent = `${formatNumber(customers.length)} client${customers.length === 1 ? "" : "s"}${data?.truncated ? " (1 000 premiers)" : ""}`;
  $$(".credits-filter").forEach((button) => {
    button.classList.toggle("active", button.dataset.filter === filter);
    const counts = { owing: data?.totals.customersOwing, to_call: data?.totals.toCall, claimed: data?.totals.claimed, all: data?.totals.customers };
    const badge = button.querySelector(".chip-count");
    if (badge) badge.textContent = counts[button.dataset.filter] !== undefined ? String(counts[button.dataset.filter]) : "";
  });
  if (!customers.length) {
    const empty = !data?.totals.customers;
    container.innerHTML = `<div class="card"><div class="empty empty-compact"><span class="empty-icon">${icon("book")}</span><p class="empty-title">${empty ? "Votre cahier de crédit est vide" : "Aucun client ici"}</p><p class="empty-text">${empty ? "Ajoutez un client qui achète à crédit, ou écrivez à votre agent sur WhatsApp : « Paul doit 12 000 »." : "Changez de filtre ou de recherche."}</p></div></div>`;
    return;
  }
  container.innerHTML = customers.map(rowMarkup).join("");
  $$("[data-credit]", container).forEach((button) => {
    button.onclick = () => void openCustomer(button.dataset.credit);
  });
}

function renderSettings() {
  const settings = data?.settings;
  if (!settings) return;
  $("#credits-settings-state").textContent = settings.remindersEnabled
    ? `Activés · ${settings.maxReminders} rappel${settings.maxReminders > 1 ? "s" : ""} au plus, tous les ${settings.repeatEveryDays} jours`
    : "Désactivés";
  if (settingsDirtyOrg === orgId()) return;
  $("#credits-reminders-enabled").checked = settings.remindersEnabled;
  const pick = (selector, value) => {
    const select = $(selector);
    if (![...select.options].some((option) => Number(option.value) === value)) select.add(new Option(String(value), String(value)));
    select.value = String(value);
  };
  pick("#credits-first", settings.firstReminderAfterDays);
  pick("#credits-repeat", settings.repeatEveryDays);
  pick("#credits-max", settings.maxReminders);
  $("#credits-skip-sundays").checked = settings.skipSundays;
}

export async function loadCredits() {
  if (!orgId()) return;
  const request = ++listRequest;
  const params = new URLSearchParams({ filter });
  if (searchText.trim()) params.set("search", searchText.trim().slice(0, 60));
  try {
    const result = await api(`${base()}?${params}`);
    if (request !== listRequest) return;
    data = result;
    renderSummary();
    renderSettings();
    renderList();
  } catch (error) {
    if (request !== listRequest) return;
    $("#credits-list").innerHTML = `<div class="card"><div class="empty empty-compact"><p class="empty-title">Cahier indisponible</p><p class="empty-text">${escapeHtml(error.message || "Réessayez dans un instant.")}</p></div></div>`;
  }
}

function setFilter(value) {
  filter = value || "owing";
  void loadCredits();
}

/* ----------------------------------------------------------------- fiche client */

function entryMarkup(entry) {
  const who = entry.createdByName || entry.createdByNumber || "";
  const meta = [formatDay(entry.occurredOn), entry.source === "WHATSAPP" ? "par WhatsApp" : "", who, entry.dueOn ? `promis pour le ${formatDay(entry.dueOn)}` : "", entry.voidedAt ? "annulée" : ""].filter(Boolean).join(" · ");
  const debt = entry.kind === "DEBT";
  return `
    <div class="credit-entry ${entry.voidedAt ? "voided" : ""}">
      <span class="credit-entry-text"><span>${debt ? "Dette" : "Paiement"}${entry.label ? ` · ${escapeHtml(entry.label)}` : ""}</span><small>${escapeHtml(meta)}</small></span>
      <span class="credit-entry-amount ${debt ? "debt" : "payment"}">${debt ? "+" : "−"}${escapeHtml(formatMoney(entry.amount))}</span>
      ${entry.voidedAt ? "" : `<button type="button" class="btn btn-sm btn-ghost admin-only" data-void-entry="${escapeHtml(entry.id)}" title="Annuler cette ligne (erreur de saisie)">${icon("undo", "icon-sm")}</button>`}
    </div>`;
}

function detailMarkup({ customer, entries, reminders }) {
  const claimed = customer.paymentClaimedAt
    ? `<div class="alert warning">${icon("hand-coins")}<div class="alert-body"><b>Le client dit avoir payé</b> (${escapeHtml(formatDate(customer.paymentClaimedAt))}). Vérifiez votre compte Mobile Money, puis notez le paiement ci-dessous. Les rappels sont en pause en attendant.
        <div><button type="button" class="btn btn-sm btn-secondary" data-claim-dismiss>Vérifié : il n'a pas payé</button></div></div></div>`
    : "";
  const toCall = customer.maxReachedAt ? `<div class="alert danger">${icon("phone")}<div class="alert-body">Tous les rappels prévus sont partis, toujours rien. Un appel de votre part ?</div></div>` : "";
  const reminderState = customer.balance > 0
    ? `${customer.reminderCount} rappel${customer.reminderCount > 1 ? "s" : ""} envoyé${customer.reminderCount > 1 ? "s" : ""}${customer.reminder.due ? " · prochain rappel au prochain passage" : customer.reminder.label ? ` · ${customer.reminder.label}` : ""}${customer.reminder.nextOn && !customer.reminder.permanent && !customer.reminder.due ? ` (à partir du ${formatDay(customer.reminder.nextOn)})` : ""}`
    : "";
  return `
    <div class="credit-balance">
      <small>${customer.balance > 0 ? "Doit" : "Solde"}</small>
      <strong>${escapeHtml(formatMoney(customer.balance))}</strong>
      ${customer.balance > 0 ? `<small>${escapeHtml(reminderState)}</small>` : "<small>Ne doit rien.</small>"}
    </div>
    ${claimed}${toCall}
    <form class="credit-entry-form" id="credit-entry-form">
      <div class="credit-kind" role="radiogroup" aria-label="Type de ligne">
        <label><input type="radio" name="credit-kind" value="DEBT" checked /><span>${icon("plus", "icon-sm")}Il prend à crédit</span></label>
        <label><input type="radio" name="credit-kind" value="PAYMENT" ${customer.balance > 0 ? "" : "disabled"} /><span>${icon("banknote", "icon-sm")}Il paie</span></label>
      </div>
      <div class="field-row">
        <label class="field"><span class="field-label">Montant (FCFA)</span><input id="credit-entry-amount" type="number" inputmode="numeric" min="1" max="50000000" step="1" required /></label>
        <label class="field" id="credit-entry-due-field"><span class="field-label">Promis pour le <span class="optional">facultatif</span></span><input id="credit-entry-due" type="date" /></label>
      </div>
      <label class="field"><span class="field-label">Détail <span class="optional">facultatif</span></span><input id="credit-entry-label" type="text" maxlength="120" placeholder="Ex. 2 sacs de riz" /></label>
      <button type="submit" class="btn btn-primary">${icon("check")}Noter dans le cahier</button>
    </form>
    ${customer.balance > 0 ? `
    <section class="credit-reminder-box admin-only" id="credit-reminder-box">
      <p class="credit-section-title">Rappel de paiement</p>
      <p class="muted">Vous pouvez aussi l'envoyer vous-même, depuis votre téléphone : il comptera comme un rappel.</p>
      <div class="credit-drawer-actions"><button type="button" class="btn btn-sm btn-secondary" data-reminder-preview>${icon("eye", "icon-sm")}Voir le rappel</button></div>
      <div id="credit-reminder-preview"></div>
    </section>` : ""}
    <p class="credit-section-title">Historique</p>
    <div class="credit-entries">${entries.length ? entries.map(entryMarkup).join("") : '<p class="muted">Aucune ligne pour le moment.</p>'}</div>
    ${reminders.length ? `<p class="credit-section-title">Rappels envoyés</p><div class="credit-entries">${reminders.map((reminder) => `<div class="credit-entry"><span class="credit-entry-text"><span>Rappel n° ${reminder.number}${reminder.manual ? " · depuis votre téléphone" : ""}</span><small>${escapeHtml(formatDate(reminder.sentAt))}</small></span><span class="credit-entry-amount">${escapeHtml(formatMoney(reminder.amount))}</span></div>`).join("")}</div>` : ""}
    <details class="admin-only">
      <summary class="credit-section-title">Modifier la fiche</summary>
      <form id="credit-edit-form" class="form-grid">
        <label class="field"><span class="field-label">Nom</span><input id="credit-edit-name" type="text" maxlength="60" required value="${escapeHtml(customer.name)}" /></label>
        <label class="field"><span class="field-label">Numéro WhatsApp</span><input id="credit-edit-phone" type="tel" maxlength="30" value="${escapeHtml(customer.phoneDisplay || "")}" placeholder="Ex. 6 90 00 00 00" /></label>
        <label class="field"><span class="field-label">Langue des rappels</span><select id="credit-edit-language">${Object.entries(LANGUAGES).map(([value, label]) => `<option value="${value}" ${customer.language === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>
        <label class="check-inline"><input id="credit-edit-paused" type="checkbox" ${customer.remindersPaused ? "checked" : ""} /> <span>Ne pas envoyer de rappel automatique à ce client</span></label>
        <div class="credit-drawer-actions">
          <button type="submit" class="btn btn-primary btn-sm">Enregistrer</button>
          ${customer.balance > 0 ? "" : `<button type="button" class="btn btn-ghost btn-danger-ghost btn-sm" data-credit-delete>${icon("trash", "icon-sm")}Retirer du cahier</button>`}
        </div>
      </form>
    </details>
    ${customer.conversationId ? `<button type="button" class="btn btn-ghost btn-sm" data-open-conversation="${escapeHtml(customer.conversationId)}">${icon("chats")}Voir la conversation</button>` : ""}`;
}

function renderDetail(detail) {
  const { customer } = detail;
  $("#credit-drawer-title").textContent = customer.name;
  $("#credit-drawer-sub").textContent = [customer.phoneDisplay || "Pas de numéro", LANGUAGES[customer.language] || ""].filter(Boolean).join(" · ");
  const body = $("#credit-drawer-body");
  body.innerHTML = detailMarkup(detail);
  if (isAgentRole()) $$(".admin-only", body).forEach((element) => element.remove());
  bindDetail(body, customer);
}

async function openCustomer(id) {
  openId = id;
  const request = ++detailRequest;
  const drawer = $("#credit-drawer");
  if (!isDrawerOpen(drawer)) {
    $("#credit-drawer-body").innerHTML = '<p class="muted">Chargement…</p>';
    openDrawer(drawer, { onClose: () => { openId = null; } });
  }
  try {
    const detail = await api(`${base()}/customers/${encodeURIComponent(id)}`);
    if (request !== detailRequest || openId !== id) return;
    renderDetail(detail);
  } catch (error) {
    if (request !== detailRequest) return;
    $("#credit-drawer-body").innerHTML = `<p class="muted">${escapeHtml(error.message || "Fiche indisponible.")}</p>`;
  }
}

/** Réponse d'une écriture : affichée seulement si la même fiche est toujours ouverte. */
function showIfStillOpen(customerId, detail) {
  if (detail && openId === customerId) {
    detailRequest += 1;
    renderDetail(detail);
  }
  void loadCredits();
}

function bindDetail(body, customer) {
  const kindInputs = $$('input[name="credit-kind"]', body);
  const syncKind = () => {
    const debt = kindInputs.find((input) => input.checked)?.value !== "PAYMENT";
    $("#credit-entry-due-field", body)?.classList.toggle("hidden", !debt);
  };
  kindInputs.forEach((input) => { input.onchange = syncKind; });

  $("#credit-entry-form", body).onsubmit = async (event) => {
    event.preventDefault();
    const kind = kindInputs.find((input) => input.checked)?.value || "DEBT";
    const amount = Number($("#credit-entry-amount", body).value);
    if (!Number.isInteger(amount) || amount <= 0) {
      showToast("Écrivez un montant en FCFA, sans centimes.", "error");
      return;
    }
    const label = $("#credit-entry-label", body).value.trim();
    const dueOn = kind === "DEBT" ? $("#credit-entry-due", body).value : "";
    const detail = await guarded(() => api(`${base()}/customers/${encodeURIComponent(customer.id)}/entries`, {
      method: "POST",
      body: JSON.stringify({ kind, amount, ...(label ? { label } : {}), ...(dueOn ? { dueOn } : {}) }),
    }));
    if (!detail) return;
    showToast(kind === "DEBT" ? `Dette de ${formatMoney(amount)} notée pour ${customer.name}.` : `Paiement de ${formatMoney(amount)} noté pour ${customer.name}.`, "success");
    showIfStillOpen(customer.id, detail);
  };

  $$("[data-void-entry]", body).forEach((button) => {
    button.onclick = async () => {
      const ok = await confirmDialog({ title: "Annuler cette ligne ?", message: "À utiliser pour une erreur de saisie. La ligne reste visible, barrée, et le solde est recalculé.", confirmLabel: "Annuler la ligne", tone: "danger" });
      if (!ok) return;
      const detail = await guarded(() => api(`${base()}/entries/${encodeURIComponent(button.dataset.voidEntry)}/void`, { method: "POST", body: "{}" }));
      if (detail) showIfStillOpen(customer.id, detail);
    };
  });

  const dismiss = $("[data-claim-dismiss]", body);
  if (dismiss) {
    dismiss.onclick = async () => {
      const detail = await guarded(() => api(`${base()}/customers/${encodeURIComponent(customer.id)}/claim/dismiss`, { method: "POST", body: "{}" }));
      if (detail) showIfStillOpen(customer.id, detail);
    };
  }

  const preview = $("[data-reminder-preview]", body);
  if (preview) {
    preview.onclick = async () => {
      try {
        const result = await api(`${base()}/customers/${encodeURIComponent(customer.id)}/reminder-preview`);
        if (openId !== customer.id) return;
        const box = $("#credit-reminder-preview", body);
        box.innerHTML = `<p class="credit-reminder-text">${escapeHtml(result.text)}</p>${result.waLink
          ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(result.waLink)}" target="_blank" rel="noopener" data-credit-manual-send="${result.number}">${icon("whatsapp", "icon-sm")}Envoyer depuis mon téléphone</a>`
          : '<p class="muted">Ajoutez son numéro pour pouvoir l\'envoyer.</p>'}`;
        const link = $("[data-credit-manual-send]", box);
        if (link) {
          // Le lien ouvre WhatsApp normalement ; en parallèle, le rappel est compté (espacement et plafond).
          link.addEventListener("click", () => {
            void api(`${base()}/customers/${encodeURIComponent(customer.id)}/reminder-sent`, { method: "POST", body: JSON.stringify({ number: Number(link.dataset.creditManualSend) }) })
              .then(() => (openId === customer.id ? openCustomer(customer.id) : undefined))
              .then(() => loadCredits())
              .catch(() => undefined);
          }, { once: true });
        }
      } catch (error) {
        showToast(error.message || "Aperçu indisponible.", "error");
      }
    };
  }

  const edit = $("#credit-edit-form", body);
  if (edit) {
    edit.onsubmit = async (event) => {
      event.preventDefault();
      const payload = {
        name: $("#credit-edit-name", body).value.trim(),
        phone: $("#credit-edit-phone", body).value.trim() || null,
        language: $("#credit-edit-language", body).value,
        remindersPaused: $("#credit-edit-paused", body).checked,
      };
      const detail = await guarded(() => api(`${base()}/customers/${encodeURIComponent(customer.id)}`, { method: "PUT", body: JSON.stringify(payload) }));
      if (!detail) return;
      showToast("Fiche enregistrée.", "success");
      showIfStillOpen(customer.id, detail);
    };
  }
  const remove = $("[data-credit-delete]", body);
  if (remove) {
    remove.onclick = async () => {
      const ok = await confirmDialog({ title: `Retirer ${customer.name} du cahier ?`, message: "Sa fiche et son historique seront supprimés.", confirmLabel: "Retirer", tone: "danger" });
      if (!ok) return;
      const done = await guarded(() => api(`${base()}/customers/${encodeURIComponent(customer.id)}`, { method: "DELETE" }));
      if (!done) return;
      await closeDrawer($("#credit-drawer"), { force: true });
      void loadCredits();
    };
  }
  $$("[data-open-conversation]", body).forEach((button) => {
    button.onclick = async () => {
      await closeDrawer($("#credit-drawer"), { force: true });
      document.dispatchEvent(new CustomEvent("brayano:open-conversation", { detail: { id: button.dataset.openConversation } }));
    };
  });
  syncKind();
}

/* ----------------------------------------------------------------- export */

async function exportCsv() {
  try {
    const result = await api(`${base()}?filter=all`);
    const header = ["Nom", "Numéro", "Doit (FCFA)", "Depuis", "Promis pour le", "Rappels envoyés", "Dernier paiement", "État"];
    const rows = result.customers.map((customer) => [
      customer.name,
      customer.phoneDisplay || "",
      customer.balance,
      customer.balance > 0 && customer.owingSince ? new Date(customer.owingSince).toISOString().slice(0, 10) : "",
      customer.balance > 0 ? customer.dueOn || "" : "",
      customer.reminderCount,
      customer.lastPaymentAt ? new Date(customer.lastPaymentAt).toISOString().slice(0, 10) : "",
      customer.paymentClaimedAt ? "Dit avoir payé" : customer.maxReachedAt ? "À appeler" : customer.balance > 0 ? customer.reminder.label || "" : "Ne doit rien",
    ]);
    const csv = `﻿${[header, ...rows].map((row) => row.map((value) => `"${neutralizeFormula(String(value ?? "")).replace(/"/g, '""').replace(/[\r\n]+/g, " ")}"`).join(";")).join("\r\n")}`;
    downloadCsv(csv, `cahier-credit-${new Date().toISOString().slice(0, 10)}.csv`);
    showToast(`${result.customers.length} client${result.customers.length > 1 ? "s" : ""} exporté${result.customers.length > 1 ? "s" : ""}.`, "success");
  } catch (error) {
    showToast(error.message || "Export impossible.", "error");
  }
}

/* ----------------------------------------------------------------- initialisation */

export function initCredits() {
  $$(".credits-filter").forEach((button) => {
    button.onclick = () => setFilter(button.dataset.filter);
  });
  $("#credits-search").addEventListener("input", debounce((event) => {
    searchText = event.target.value;
    void loadCredits();
  }, 250));
  $("#credits-export").onclick = () => void exportCsv();

  const settingsForm = $("#credits-settings-form");
  settingsForm.addEventListener("input", () => { settingsDirtyOrg = orgId(); });
  settingsForm.addEventListener("change", () => { settingsDirtyOrg = orgId(); });
  settingsForm.onsubmit = async (event) => {
    event.preventDefault();
    const payload = {
      remindersEnabled: $("#credits-reminders-enabled").checked,
      firstReminderAfterDays: Number($("#credits-first").value),
      repeatEveryDays: Number($("#credits-repeat").value),
      maxReminders: Number($("#credits-max").value),
      skipSundays: $("#credits-skip-sundays").checked,
    };
    const saved = await guarded(() => api(`${base()}/settings`, { method: "PUT", body: JSON.stringify(payload) }));
    if (!saved) return;
    settingsDirtyOrg = null;
    showToast(saved.remindersEnabled ? "Rappels automatiques activés." : "Réglages enregistrés.", "success");
    void loadCredits();
  };

  $("#credits-add").onclick = () => {
    $("#credit-new-form").reset();
    openDrawer($("#credit-new-drawer"), { focus: "#credit-new-name" });
  };
  $("#credit-new-form").onsubmit = async (event) => {
    event.preventDefault();
    const name = $("#credit-new-name").value.trim();
    const phone = $("#credit-new-phone").value.trim();
    const amount = Number($("#credit-new-amount").value);
    if ($("#credit-new-amount").value && (!Number.isInteger(amount) || amount <= 0)) {
      showToast("Écrivez un montant en FCFA, sans centimes.", "error");
      return;
    }
    const detail = await guarded(async () => {
      const created = await api(`${base()}/customers`, { method: "POST", body: JSON.stringify({ name, language: $("#credit-new-language").value, ...(phone ? { phone } : {}) }) });
      if (!amount) return created;
      return api(`${base()}/customers/${encodeURIComponent(created.customer.id)}/entries`, { method: "POST", body: JSON.stringify({ kind: "DEBT", amount }) });
    });
    if (!detail) return;
    await closeDrawer($("#credit-new-drawer"), { force: true });
    showToast(`${detail.customer.name} ajouté au cahier.`, "success");
    void loadCredits();
    void openCustomer(detail.customer.id);
  };
}
