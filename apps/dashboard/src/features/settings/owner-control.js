import { api } from "../../services/api.js";
import { getState } from "../../state/store.js";
import { confirmDialog } from "../../ui/confirm.js";
import { icon } from "../../ui/icons.js";
import { $, escapeHtml, showToast } from "../../utils/dom.js";

/**
 * Piloter l'agent par WhatsApp : numéros de gestion, discussion « Moi », bilan du soir, annonces du moment.
 * Réservé au propriétaire (le serveur refuse ces réglages aux employés).
 */

let state = null;

const base = () => `/organizations/${getState().organizationId}/owner-control`;
const DAY = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const formatDay = (day) => {
  const date = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? day : DAY.format(date);
};

function managerRow(manager) {
  return `
    <article class="list-row" data-id="${escapeHtml(manager.id)}">
      <span class="icon-tile success">${icon("whatsapp")}</span>
      <div class="list-main">
        <span class="list-title truncate">${escapeHtml(manager.label || manager.displayNumber)}</span>
        <span class="list-sub truncate">${manager.label ? escapeHtml(manager.displayNumber) : "Peut piloter l’agent et reçoit le bilan du soir"}</span>
      </div>
      <button type="button" class="btn btn-sm btn-ghost btn-danger-ghost" data-remove-manager="${escapeHtml(manager.id)}">${icon("trash")}Retirer</button>
    </article>`;
}

function noticeRow(notice) {
  return `
    <article class="list-row" data-id="${escapeHtml(notice.id)}">
      <span class="icon-tile warning">${icon("megaphone")}</span>
      <div class="list-main">
        <span class="list-title owner-notice-title">${escapeHtml(notice.text)}</span>
        <span class="list-sub">${notice.endsOn ? `Jusqu’au ${escapeHtml(formatDay(notice.endsOn))} inclus` : "Jusqu’à ce que vous la retiriez"}</span>
      </div>
      <button type="button" class="btn btn-sm btn-ghost btn-danger-ghost" data-remove-notice="${escapeHtml(notice.id)}">${icon("trash")}Retirer</button>
    </article>`;
}

function render() {
  if (!state) return;
  $("#owner-managers-list").innerHTML = state.managers.map(managerRow).join("")
    || `<div class="empty empty-compact"><span class="empty-icon">${icon("whatsapp")}</span><p class="empty-title">Aucun numéro de gestion</p><p class="empty-text">Ajoutez votre numéro WhatsApp personnel pour piloter l’agent et recevoir le bilan du soir.</p></div>`;
  $("#owner-notices-list").innerHTML = state.notices.map(noticeRow).join("")
    || `<div class="empty empty-compact"><p class="empty-text">Aucune annonce en cours.</p></div>`;

  $("#owner-self-chat").checked = state.settings.selfChatEnabled;
  $("#owner-report-enabled").checked = state.settings.dailyReportEnabled;
  $("#owner-report-hour").value = String(state.settings.dailyReportHour);
  $("#owner-report-hour").disabled = !state.settings.dailyReportEnabled;
  $("#owner-alerts-enabled").checked = state.settings.ownerAlertsEnabled !== false;
  $("#owner-morning-enabled").checked = state.settings.morningDigestEnabled !== false;
  $("#owner-morning-hour").value = String(state.settings.morningDigestHour ?? 7);
  $("#owner-morning-hour").disabled = state.settings.morningDigestEnabled === false;

  const hint = $("#owner-business-number");
  const hasRecipient = state.managers.length > 0 || state.settings.selfChatEnabled;
  hint.hidden = false;
  hint.innerHTML = !state.whatsappConnected
    ? `${icon("alert")}<span>Connectez d’abord le WhatsApp de l’entreprise (page « WhatsApp ») : c’est à ce numéro que vous écrirez.</span>`
    : hasRecipient
      ? `${icon("check-circle")}<span>C’est prêt. Depuis ${state.managers.length ? "un numéro de gestion" : "la discussion « Moi »"}, écrivez <b>aide</b> ${state.businessNumber ? `au <b>${escapeHtml(state.businessNumber)}</b>` : "au numéro de l’entreprise"} pour commencer.</span>`
      : `${icon("info")}<span>Ajoutez ci-dessous le numéro depuis lequel vous écrirez ${state.businessNumber ? `au <b>${escapeHtml(state.businessNumber)}</b>` : "au numéro de l’entreprise"}.</span>`;
  hint.classList.toggle("is-ready", state.whatsappConnected && hasRecipient);
  $("#owner-report-now").disabled = !state.whatsappConnected || !hasRecipient;
}

export async function loadOwnerControl() {
  if (!getState().organizationId || !$("#owner-managers-list")) return;
  try {
    state = await api(base());
    render();
  } catch (error) {
    $("#owner-managers-list").innerHTML = `<div class="empty empty-compact"><p class="empty-text">${escapeHtml(error.message)}</p></div>`;
  }
}

async function call(path, options, success) {
  try {
    state = await api(`${base()}${path}`, options);
    render();
    if (success) showToast(success, "success");
    return true;
  } catch (error) {
    showToast(error.message, "error");
    return false;
  }
}

async function addManager(event) {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  const ok = await call("/managers", {
    method: "POST",
    body: JSON.stringify({ whatsappNumber: $("#owner-manager-number").value, label: $("#owner-manager-label").value }),
  }, "Numéro ajouté. Écrivez « aide » à votre agent depuis ce numéro pour essayer.");
  if (ok) event.target.reset();
  button.disabled = false;
}

async function removeManager(id) {
  const manager = state?.managers.find((entry) => entry.id === id);
  const confirmed = await confirmDialog({
    title: `Retirer ${manager?.label || manager?.displayNumber || "ce numéro"} ?`,
    message: "Ce numéro ne pourra plus donner d’ordres à l’agent et ne recevra plus le bilan du soir.",
    confirmLabel: "Retirer",
  });
  if (confirmed) await call(`/managers/${encodeURIComponent(id)}`, { method: "DELETE" }, "Numéro retiré.");
}

async function addNotice(event) {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  const ok = await call("/notices", {
    method: "POST",
    body: JSON.stringify({ text: $("#owner-notice-text").value, endsOn: $("#owner-notice-end").value || null }),
  }, "Annonce publiée : votre agent en parlera aux clients.");
  if (ok) event.target.reset();
  button.disabled = false;
}

async function saveSettings(changes, message) {
  const ok = await call("/settings", { method: "PUT", body: JSON.stringify(changes) }, message);
  if (!ok) render(); // remet les interrupteurs dans leur état réel
}

async function sendReportNow() {
  const button = $("#owner-report-now");
  button.disabled = true;
  try {
    const { delivered } = await api(`${base()}/report/send`, { method: "POST" });
    showToast(delivered ? "Bilan envoyé sur WhatsApp." : "Le bilan n’a pas pu partir. Vérifiez que WhatsApp est connecté.", delivered ? "success" : "error");
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    render();
  }
}

export function initOwnerControl() {
  const hour = $("#owner-report-hour");
  if (!hour) return;
  hour.innerHTML = Array.from({ length: 18 }, (_, index) => index + 6).map((value) => `<option value="${value}">${value} h</option>`).join("");
  $("#owner-manager-form").onsubmit = addManager;
  $("#owner-notice-form").onsubmit = addNotice;
  $("#owner-managers-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-manager]");
    if (button) void removeManager(button.dataset.removeManager);
  });
  $("#owner-notices-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-notice]");
    if (button) void call(`/notices/${encodeURIComponent(button.dataset.removeNotice)}`, { method: "DELETE" }, "Annonce retirée.");
  });
  $("#owner-self-chat").addEventListener("change", (event) => {
    void saveSettings({ selfChatEnabled: event.target.checked }, event.target.checked ? "Écrivez maintenant à votre agent dans la discussion « Moi »." : "Discussion « Moi » désactivée.");
  });
  $("#owner-report-enabled").addEventListener("change", (event) => {
    void saveSettings({ dailyReportEnabled: event.target.checked }, event.target.checked ? "Bilan du soir activé." : "Bilan du soir désactivé.");
  });
  hour.addEventListener("change", () => void saveSettings({ dailyReportHour: Number(hour.value) }, `Le bilan arrivera chaque jour à ${hour.value} h.`));
  const morning = $("#owner-morning-hour");
  morning.innerHTML = Array.from({ length: 8 }, (_, index) => index + 5).map((value) => `<option value="${value}">${value} h</option>`).join("");
  $("#owner-alerts-enabled").addEventListener("change", (event) => {
    void saveSettings({ ownerAlertsEnabled: event.target.checked }, event.target.checked ? "Vous recevrez les alertes sur WhatsApp." : "Alertes WhatsApp désactivées.");
  });
  $("#owner-morning-enabled").addEventListener("change", (event) => {
    void saveSettings({ morningDigestEnabled: event.target.checked }, event.target.checked ? "Résumé du matin activé." : "Résumé du matin désactivé.");
  });
  morning.addEventListener("change", () => void saveSettings({ morningDigestHour: Number(morning.value) }, `Le résumé arrivera chaque matin à ${morning.value} h.`));
  $("#owner-report-now").addEventListener("click", () => void sendReportNow());
}
