import { api } from "../../services/api.js";
import { $, escapeHtml, showToast } from "../../utils/dom.js";
import { getState } from "../../state/store.js";
import { formatPhone } from "../../utils/format.js";
import { icon } from "../../ui/icons.js";

/**
 * Réglages des commandes (propriétaire) : messages automatiques au client, livreurs,
 * carte de fidélité et relance des clients inactifs. Panneau replié par défaut.
 */

let couriers = [];
const org = () => `/organizations/${getState().organizationId}`;

export function getCouriers() {
  return couriers;
}

export async function loadCouriers() {
  try {
    couriers = (await api(`${org()}/couriers`)).couriers;
  } catch {
    couriers = [];
  }
  return couriers;
}

export async function addCourier(name, phone) {
  const { courier } = await api(`${org()}/couriers`, { method: "POST", body: JSON.stringify({ name, phone: phone || null }) });
  couriers = [...couriers, courier].sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return courier;
}

function couriersMarkup() {
  if (!couriers.length) return `<p class="muted small">Aucun livreur pour le moment. Ajoutez-en un pour le choisir quand une commande part.</p>`;
  return `<ul class="courier-list">${couriers.map((courier) => `
    <li>
      <span class="courier-name">${icon("truck", "icon-sm")}<b>${escapeHtml(courier.name)}</b>${courier.phone ? `<small>${escapeHtml(formatPhone(courier.phone))}</small>` : ""}</span>
      <button type="button" class="btn btn-sm btn-ghost btn-icon" data-remove-courier="${escapeHtml(courier.id)}" aria-label="Retirer ${escapeHtml(courier.name)}">${icon("trash")}</button>
    </li>`).join("")}</ul>`;
}

function render(orderSettings, loyalty) {
  $("#orders-settings").innerHTML = `
    <section class="card card-pad stack-lg">
      <div class="setting-row">
        <span class="icon-tile" aria-hidden="true">${icon("message-text")}</span>
        <div class="setting-text">
          <p class="setting-title">Messages automatiques au client</p>
          <p class="setting-desc">Le client reçoit un court message WhatsApp quand sa commande est confirmée, part en livraison, puis est livrée.</p>
        </div>
        <label class="switch"><input id="orders-updates" type="checkbox" ${orderSettings.customerUpdates !== false ? "checked" : ""} aria-label="Messages automatiques au client" /><span class="switch-track" aria-hidden="true"></span></label>
      </div>
      <div class="setting-row">
        <span class="icon-tile" aria-hidden="true">${icon("star")}</span>
        <div class="setting-text">
          <p class="setting-title">Demander un avis après la livraison</p>
          <p class="setting-desc">Le message « livrée » invite le client à noter sa commande de 1 à 5. Les avis s’affichent sur votre boutique.</p>
        </div>
        <label class="switch"><input id="orders-reviews" type="checkbox" ${orderSettings.reviewRequests !== false ? "checked" : ""} aria-label="Demander un avis après la livraison" /><span class="switch-track" aria-hidden="true"></span></label>
      </div>
      <div class="setting-row">
        <span class="icon-tile" aria-hidden="true">${icon("receipt")}</span>
        <div class="setting-text">
          <p class="setting-title">Reçu automatique</p>
          <p class="setting-desc">Le client reçoit un reçu PDF sur WhatsApp dès que sa commande est marquée payée ou livrée (une seule fois).</p>
        </div>
        <label class="switch"><input id="orders-receipts" type="checkbox" ${orderSettings.receipts !== false ? "checked" : ""} aria-label="Reçu automatique" /><span class="switch-track" aria-hidden="true"></span></label>
      </div>
    </section>

    <section class="card card-pad stack">
      <div class="pane-head"><h2>Livreurs</h2><p>Choisissez-les quand une commande part. Le client voit le nom et le numéro du livreur.</p></div>
      <div id="couriers-box">${couriersMarkup()}</div>
      <form id="courier-form" class="inline-form">
        <input id="courier-name" type="text" maxlength="60" placeholder="Nom du livreur" aria-label="Nom du livreur" required />
        <input id="courier-phone" type="tel" maxlength="30" placeholder="Numéro WhatsApp (facultatif)" aria-label="Numéro du livreur" />
        <button type="submit" class="btn btn-secondary">${icon("plus")}Ajouter</button>
      </form>
    </section>

    <form id="loyalty-form" class="card card-pad stack-lg">
      <div class="setting-row">
        <span class="icon-tile primary-tile" aria-hidden="true">${icon("gift")}</span>
        <div class="setting-text">
          <p class="setting-title">Carte de fidélité</p>
          <p class="setting-desc">Chaque commande livrée compte un achat. La carte complète, le client gagne votre cadeau. L’agent lui dit où il en est.</p>
        </div>
        <label class="switch"><input id="loyalty-enabled" type="checkbox" ${loyalty.enabled ? "checked" : ""} aria-label="Carte de fidélité" /><span class="switch-track" aria-hidden="true"></span></label>
      </div>
      <div class="field-row">
        <label class="field"><span class="field-label">Achats pour gagner</span><input id="loyalty-needed" type="number" inputmode="numeric" min="2" max="50" value="${escapeHtml(loyalty.purchasesNeeded)}" /></label>
        <label class="field"><span class="field-label">Cadeau</span><input id="loyalty-reward" type="text" maxlength="120" value="${escapeHtml(loyalty.reward)}" placeholder="Ex. 1 article offert, -20 %, livraison gratuite" /></label>
      </div>
      <div class="setting-row">
        <span class="icon-tile" aria-hidden="true">${icon("repeat")}</span>
        <div class="setting-text">
          <p class="setting-title">Relancer les clients inactifs</p>
          <p class="setting-desc">Un seul message chaleureux au client qui n’a rien acheté ni écrit depuis un moment, aux heures d’ouverture. Il peut répondre STOP.</p>
        </div>
        <label class="switch"><input id="winback-enabled" type="checkbox" ${loyalty.winbackEnabled ? "checked" : ""} aria-label="Relancer les clients inactifs" /><span class="switch-track" aria-hidden="true"></span></label>
      </div>
      <div class="field-row">
        <label class="field"><span class="field-label">Après</span><div class="input-suffix"><input id="winback-days" type="number" inputmode="numeric" min="7" max="365" value="${escapeHtml(loyalty.winbackDays)}" /><span>jours</span></div></label>
        <label class="field"><span class="field-label">Offre de retour <span class="optional">facultatif</span></span><input id="winback-offer" type="text" maxlength="160" value="${escapeHtml(loyalty.winbackOffer || "")}" placeholder="Ex. -10 % sur votre prochaine commande" /></label>
      </div>
      <div class="form-actions"><button type="submit" class="btn btn-primary">${icon("check")}Enregistrer</button></div>
    </form>`;
  wire();
}

function wire() {
  $("#orders-updates").onchange = async (event) => {
    const input = event.currentTarget;
    try {
      await api(`${org()}/orders/settings`, { method: "PUT", body: JSON.stringify({ customerUpdates: input.checked }) });
      showToast(input.checked ? "Vos clients seront prévenus à chaque étape." : "Messages automatiques coupés.", "success");
    } catch (error) {
      input.checked = !input.checked;
      showToast(error.message || "Impossible d’enregistrer le réglage.", "error");
    }
  };
  $("#orders-reviews").onchange = async (event) => {
    const input = event.currentTarget;
    try {
      await api(`${org()}/orders/settings`, { method: "PUT", body: JSON.stringify({ reviewRequests: input.checked }) });
      showToast(input.checked ? "L’agent demandera une note après chaque livraison." : "Demande d’avis coupée.", "success");
    } catch (error) {
      input.checked = !input.checked;
      showToast(error.message || "Impossible d’enregistrer le réglage.", "error");
    }
  };
  $("#orders-receipts").onchange = async (event) => {
    const input = event.currentTarget;
    try {
      await api(`${org()}/orders/settings`, { method: "PUT", body: JSON.stringify({ receipts: input.checked }) });
      showToast(input.checked ? "Le reçu partira tout seul au paiement ou à la livraison." : "Reçu automatique coupé. Vous pouvez toujours l’envoyer depuis une commande.", "success");
    } catch (error) {
      input.checked = !input.checked;
      showToast(error.message || "Impossible d’enregistrer le réglage.", "error");
    }
  };
  $("#courier-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await addCourier($("#courier-name").value.trim(), $("#courier-phone").value.trim());
      $("#courier-name").value = "";
      $("#courier-phone").value = "";
      refreshCouriers();
      showToast("Livreur ajouté.", "success");
    } catch (error) {
      showToast(error.message || "Ajout impossible.", "error");
    }
  };
  refreshCouriers();
  $("#loyalty-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api(`${org()}/loyalty`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: $("#loyalty-enabled").checked,
          purchasesNeeded: Number($("#loyalty-needed").value),
          reward: $("#loyalty-reward").value.trim(),
          winbackEnabled: $("#winback-enabled").checked,
          winbackDays: Number($("#winback-days").value),
          winbackOffer: $("#winback-offer").value.trim() || null,
        }),
      });
      showToast("Fidélité enregistrée.", "success");
      document.dispatchEvent(new CustomEvent("brayano:orders-refresh"));
    } catch (error) {
      showToast(error.message || "Impossible d’enregistrer.", "error");
    }
  };
}

function refreshCouriers() {
  const box = $("#couriers-box");
  if (!box) return;
  box.innerHTML = couriersMarkup();
  box.querySelectorAll("[data-remove-courier]").forEach((button) => {
    button.onclick = async () => {
      try {
        await api(`${org()}/couriers/${button.dataset.removeCourier}`, { method: "DELETE" });
        couriers = couriers.filter((courier) => courier.id !== button.dataset.removeCourier);
        refreshCouriers();
      } catch (error) {
        showToast(error.message || "Suppression impossible.", "error");
      }
    };
  });
}

export async function toggleOrderSettings() {
  const panel = $("#orders-settings");
  const open = panel.classList.contains("hidden");
  $("#orders-settings-toggle").setAttribute("aria-expanded", String(open));
  if (!open) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  panel.innerHTML = `<div class="card card-pad"><span class="skeleton skeleton-line" style="width:40%"></span></div>`;
  try {
    const [orderSettings, loyalty] = await Promise.all([api(`${org()}/orders/settings`), api(`${org()}/loyalty`), loadCouriers()]);
    render(orderSettings.settings, loyalty.settings);
  } catch (error) {
    panel.innerHTML = `<div class="card card-pad"><p class="muted">${escapeHtml(error.message || "Réglages indisponibles.")}</p></div>`;
  }
}
