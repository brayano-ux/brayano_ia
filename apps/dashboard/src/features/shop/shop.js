import { api } from "../../services/api.js";
import { getState } from "../../state/store.js";
import { $, escapeHtml, showToast } from "../../utils/dom.js";
import { icon } from "../../ui/icons.js";
import { confirmDialog } from "../../ui/confirm.js";
import { registerLeaveGuard } from "../navigation/navigation.js";

/**
 * Page « Boutique en ligne » : ouvrir ou fermer la boutique, son lien à partager, son adresse et sa présentation.
 * L'interrupteur n'enregistre QUE l'ouverture : il ne réécrit jamais les champs en cours de saisie.
 */

let overview = null;
let cleanSnapshot = "";
let saving = false;
let loadRequest = 0;

const base = () => `/organizations/${getState().organizationId}/shop`;
const formatNumber = (value) => new Intl.NumberFormat("fr-FR").format(value || 0);

function snapshot() {
  return JSON.stringify([$("#shop-slug").value.trim(), $("#shop-description").value.trim(), $("#shop-delivery").value.trim()]);
}

function hasUnsavedChanges() {
  return Boolean(cleanSnapshot) && snapshot() !== cleanSnapshot;
}

function renderLink() {
  const { settings, url, number, activeProducts } = overview;
  $("#shop-enabled").checked = settings.enabled;
  $("#shop-state").textContent = settings.enabled
    ? "Ouverte : partagez le lien ci-dessous."
    : activeProducts ? "Fermée : le lien affiche « Boutique introuvable »." : "Ajoutez d’abord vos articles dans « Produits ».";
  const link = $("#shop-url");
  link.textContent = url;
  link.href = url;
  const message = `Découvrez notre boutique et commandez en quelques secondes : ${url}`;
  $("#shop-share-wa").href = `https://wa.me/?text=${encodeURIComponent(message)}`;
  $("#shop-share-fb").href = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`;
  const warning = !number.phone
    ? "Aucun numéro WhatsApp relié : vos clients ne pourront pas envoyer leur commande. Reliez WhatsApp depuis la page « WhatsApp »."
    : !number.connected
      ? "WhatsApp est déconnecté : les commandes envoyées ne seront pas enregistrées automatiquement. Reconnectez-le depuis la page « WhatsApp »."
      : "";
  $("#shop-number-warning").classList.toggle("hidden", !warning);
  $("#shop-number-text").textContent = warning;
}

function renderSummary() {
  const { stats30d, activeProducts } = overview;
  const tile = (iconName, tone, label, value, hint) => `
    <div class="card summary-tile">
      <span class="icon-tile ${tone}">${icon(iconName)}</span>
      <span class="summary-text"><small>${escapeHtml(label)}</small><strong>${escapeHtml(value)}</strong><span>${escapeHtml(hint)}</span></span>
    </div>`;
  $("#shop-summary").innerHTML = [
    tile("bag", "success", "Commandes reçues", formatNumber(stats30d.orders), "par la boutique, 30 derniers jours"),
    tile("store", "primary-tile", "Paniers préparés", formatNumber(stats30d.carts), "30 derniers jours (envoyés ou non)"),
    tile("package", "warning", "Articles en vitrine", formatNumber(activeProducts), "produits actifs"),
  ].join("");
}

function fillForm() {
  const { settings, url } = overview;
  $("#shop-base").textContent = `${url.slice(0, url.length - settings.slug.length)}`;
  $("#shop-slug").value = settings.slug;
  $("#shop-description").value = settings.description || "";
  $("#shop-delivery").value = settings.deliveryInfo || "";
  cleanSnapshot = snapshot();
}

export async function loadShop() {
  const request = ++loadRequest;
  try {
    const result = await api(base());
    if (request !== loadRequest) return;
    overview = result;
    renderLink();
    renderSummary();
    // Des modifications en cours ne sont jamais écrasées par un rechargement de la page.
    if (!hasUnsavedChanges()) fillForm();
    void loadReviews();
    void loadPromos();
  } catch (error) {
    showToast(error.message, "error");
  }
}

async function onToggle(event) {
  const enabled = event.target.checked;
  event.target.disabled = true;
  try {
    const result = await api(base(), { method: "PUT", body: JSON.stringify({ enabled }) });
    overview = { ...result, settings: { ...overview.settings, enabled: result.settings.enabled } };
    renderLink();
    renderSummary();
    showToast(enabled ? "Boutique ouverte : partagez votre lien !" : "Boutique fermée.", "success");
  } catch (error) {
    event.target.checked = !enabled;
    showToast(error.message, "error");
  } finally {
    event.target.disabled = false;
  }
}

async function onSubmit(event) {
  event.preventDefault();
  if (saving) {
    showToast("Enregistrement en cours : réessayez dans un instant.", "info");
    return;
  }
  saving = true;
  const button = $("#shop-save");
  button.disabled = true;
  button.classList.add("is-loading");
  try {
    overview = await api(base(), {
      method: "PUT",
      body: JSON.stringify({
        slug: $("#shop-slug").value.trim().toLowerCase(),
        description: $("#shop-description").value.trim() || null,
        deliveryInfo: $("#shop-delivery").value.trim() || null,
      }),
    });
    renderLink();
    renderSummary();
    fillForm();
    showToast("Boutique enregistrée.", "success");
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    saving = false;
    button.disabled = false;
    button.classList.remove("is-loading");
  }
}

async function copyLink() {
  const url = overview?.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast("Lien copié.", "success");
  } catch {
    showToast(url, "info");
  }
}

/* ------------------------------------------------------------ avis */
const stars = (n) => "★".repeat(n) + "☆".repeat(5 - n);

async function loadReviews() {
  const box = $("#shop-reviews");
  if (!box) return;
  try {
    const { reviews, average, count } = await api(`/organizations/${getState().organizationId}/reviews`);
    if (!count) {
      box.innerHTML = `<p class="muted">Aucun avis pour l’instant. Ils arriveront après vos prochaines livraisons.</p>`;
      return;
    }
    box.innerHTML = `
      <p class="reviews-score"><strong>${String(Math.round(average * 10) / 10).replace(".", ",")}</strong><span class="stars" aria-hidden="true">${stars(Math.round(average))}</span><span class="muted">${count} avis</span></p>
      <ul class="reviews-list">${reviews.map((review) => `
        <li class="review-item${review.hidden ? " is-hidden" : ""}">
          <div class="grow">
            <p><span class="stars" aria-label="${review.rating} sur 5">${stars(review.rating)}</span> <strong>${escapeHtml(review.customerName || "Client")}</strong> <span class="muted">· ${new Date(review.createdAt).toLocaleDateString("fr-FR")}</span></p>
            ${review.comment ? `<p class="review-comment">${escapeHtml(review.comment)}</p>` : ""}
          </div>
          <button type="button" class="btn btn-ghost btn-sm" data-review="${escapeHtml(review.id)}" data-hidden="${review.hidden ? "1" : ""}">${icon(review.hidden ? "eye" : "eye-off", "icon-sm")}${review.hidden ? "Afficher" : "Masquer"}</button>
        </li>`).join("")}</ul>`;
    box.querySelectorAll("[data-review]").forEach((button) => {
      button.onclick = async () => {
        try {
          await api(`/organizations/${getState().organizationId}/reviews/${button.dataset.review}`, { method: "PUT", body: JSON.stringify({ hidden: !button.dataset.hidden }) });
          await loadReviews();
        } catch (error) {
          showToast(error.message, "error");
        }
      };
    });
  } catch {
    box.innerHTML = `<p class="muted">Avis indisponibles pour le moment.</p>`;
  }
}

/* ------------------------------------------------------------ codes promo */
const promoBase = () => `/organizations/${getState().organizationId}/promo-codes`;
const PROMO_STATUS = {
  active: { label: "En cours", tone: "success" },
  paused: { label: "Arrêté", tone: "neutral" },
  expired: { label: "Terminé", tone: "neutral" },
  used_up: { label: "Épuisé", tone: "warning" },
};
const shortDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("fr-FR", { day: "numeric", month: "long", timeZone: "UTC" });

function promoMeta(promo) {
  return [
    promo.minTotal ? `dès ${formatNumber(promo.minTotal)} FCFA` : null,
    promo.endsOn ? `jusqu’au ${shortDay(promo.endsOn)}` : "sans date de fin",
    promo.maxUses ? `${promo.usedCount}/${promo.maxUses} utilisations` : `${promo.usedCount} utilisation${promo.usedCount > 1 ? "s" : ""}`,
    promo.oncePerCustomer ? "une fois par client" : null,
  ].filter(Boolean).join(" · ");
}

async function loadPromos() {
  const box = $("#promo-list");
  if (!box) return;
  try {
    const { promoCodes } = await api(promoBase());
    if (!promoCodes.length) {
      box.innerHTML = `<p class="muted">Aucun code pour l’instant. Exemple : <b>NOEL10</b> pour -10 % jusqu’au 31 décembre.</p>`;
      return;
    }
    box.innerHTML = `<ul class="promo-list">${promoCodes.map((promo) => {
      const status = PROMO_STATUS[promo.status] || PROMO_STATUS.active;
      const canToggle = promo.status === "active" || promo.status === "paused";
      return `<li class="promo-item${promo.status === "active" ? "" : " is-off"}">
        <div class="grow">
          <p><span class="promo-code">${escapeHtml(promo.code)}</span> · <strong>${escapeHtml(promo.label)}</strong> <span class="badge ${status.tone}">${status.label}</span></p>
          <p class="promo-meta">${escapeHtml(promoMeta(promo))}</p>
        </div>
        <div class="promo-actions">
          ${canToggle ? `<button type="button" class="btn btn-ghost btn-sm" data-promo-toggle="${escapeHtml(promo.id)}" data-active="${promo.active ? "1" : ""}">${icon(promo.active ? "pause" : "play", "icon-sm")}${promo.active ? "Arrêter" : "Relancer"}</button>` : ""}
          <button type="button" class="btn-icon btn-sm btn-ghost" data-promo-delete="${escapeHtml(promo.id)}" data-code="${escapeHtml(promo.code)}" aria-label="Supprimer le code ${escapeHtml(promo.code)}">${icon("trash", "icon-sm")}</button>
        </div>
      </li>`;
    }).join("")}</ul>`;
    box.querySelectorAll("[data-promo-toggle]").forEach((button) => {
      button.onclick = async () => {
        try {
          await api(`${promoBase()}/${button.dataset.promoToggle}`, { method: "PUT", body: JSON.stringify({ active: !button.dataset.active }) });
          showToast(button.dataset.active ? "Code arrêté : il n’est plus accepté." : "Code relancé.", "success");
          await loadPromos();
        } catch (error) {
          showToast(error.message, "error");
        }
      };
    });
    box.querySelectorAll("[data-promo-delete]").forEach((button) => {
      button.onclick = async () => {
        const confirmed = await confirmDialog({ title: `Supprimer le code ${button.dataset.code} ?`, message: "Il ne sera plus accepté. Les commandes déjà passées avec ce code ne changent pas.", confirmLabel: "Supprimer", tone: "danger", iconName: "trash" });
        if (!confirmed) return;
        try {
          await api(`${promoBase()}/${button.dataset.promoDelete}`, { method: "DELETE" });
          showToast("Code supprimé.", "success");
          await loadPromos();
        } catch (error) {
          showToast(error.message, "error");
        }
      };
    });
  } catch {
    box.innerHTML = `<p class="muted">Codes promo indisponibles pour le moment.</p>`;
  }
}

function togglePromoForm(open) {
  const form = $("#promo-form");
  form.classList.toggle("hidden", !open);
  $("#promo-add").classList.toggle("hidden", open);
  if (open) {
    form.reset();
    $("#promo-code").focus();
  }
}

async function onPromoSubmit(event) {
  event.preventDefault();
  const kind = $("#promo-kind").value;
  const value = Number($("#promo-value").value);
  const number = (selector) => ($(selector).value.trim() === "" ? null : Math.floor(Number($(selector).value)));
  if (!$("#promo-code").value.trim()) return showToast("Écrivez le code (ex. NOEL10).", "error");
  if (!Number.isFinite(value) || value < 1) return showToast("Indiquez la réduction (ex. 10 %).", "error");
  const button = $("#promo-save");
  button.disabled = true;
  try {
    const { promoCode } = await api(promoBase(), {
      method: "POST",
      body: JSON.stringify({
        code: $("#promo-code").value.trim(),
        percentOff: kind === "percent" ? Math.floor(value) : null,
        amountOff: kind === "amount" ? Math.floor(value) : null,
        endsOn: $("#promo-ends").value || null,
        maxUses: number("#promo-max"),
        minTotal: number("#promo-min"),
        oncePerCustomer: $("#promo-once").checked,
      }),
    });
    togglePromoForm(false);
    showToast(promoCode.statusQueued ? `Code ${promoCode.code} créé. Il sera publié sur votre statut WhatsApp dans 2 minutes.` : `Code ${promoCode.code} créé.`, "success");
    await loadPromos();
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

export function initShop() {
  $("#promo-add").addEventListener("click", () => togglePromoForm(true));
  $("#promo-cancel").addEventListener("click", () => togglePromoForm(false));
  $("#promo-form").addEventListener("submit", (event) => void onPromoSubmit(event));
  $("#shop-enabled").addEventListener("change", (event) => void onToggle(event));
  $("#shop-form").addEventListener("submit", (event) => void onSubmit(event));
  $("#shop-copy").addEventListener("click", () => void copyLink());
  registerLeaveGuard("shop", hasUnsavedChanges, () => { if (overview) fillForm(); });
}
