import { api } from "../../services/api.js";
import { $, $$, escapeHtml, showToast } from "../../utils/dom.js";
import { formatDateTime } from "../../utils/format.js";
import { getState } from "../../state/store.js";
import { confirmDialog } from "../../ui/confirm.js";
import { icon } from "../../ui/icons.js";

/**
 * Statut WhatsApp (page « Messages groupés ») : publication automatique des nouveautés et des codes promo,
 * publication à la demande, derniers statuts publiés ou prévus. Réservé au propriétaire : la section reste
 * cachée si l'API la refuse (compte employé).
 */

const STATE = {
  PENDING: ["Prévu", "info"],
  SENT: ["Publié", "success"],
  FAILED: ["Échec", "danger"],
  SKIPPED: ["Non publié", "neutral"],
};

let settings = null;
let limits = { perDay: 5 };
let postedToday = 0;
let publishing = false;

const orgPath = () => `/organizations/${getState().organizationId}`;
const base = () => `${orgPath()}/whatsapp-status`;

/** *gras* WhatsApp → gras à l'écran (le texte est déjà échappé). */
const whatsappBold = (html) => html.replace(/\*([^*\n]+)\*/g, "<b>$1</b>");

function whatOf(post) {
  if (post.kind === "product") return `Nouveauté · ${post.productName || "produit retiré"}`;
  if (post.kind === "promo") return `Code promo${post.promoCode ? ` ${post.promoCode}` : ""}`;
  return "Publication";
}

function whenOf(post) {
  if (post.state === "PENDING") return `vers ${formatDateTime(post.scheduledAt)}`;
  if (post.state === "SENT" && post.sentAt) return `${formatDateTime(post.sentAt)}${post.audience ? ` · vu par ${post.audience} client${post.audience > 1 ? "s" : ""} au plus` : ""}`;
  return formatDateTime(post.createdAt);
}

function postMarkup(post) {
  const [label, tone] = STATE[post.state] || [post.state, "neutral"];
  const thumb = post.imageUrl
    ? `<img class="status-thumb" src="${escapeHtml(post.imageUrl)}" alt="" loading="lazy" />`
    : `<span class="status-thumb text-only" aria-hidden="true">${icon(post.kind === "promo" ? "gift" : post.kind === "product" ? "package" : "message-text")}</span>`;
  const text = post.text?.trim()
    ? `<p class="status-text">${whatsappBold(escapeHtml(post.text))}</p>`
    : `<p class="status-text is-placeholder">Texte préparé au moment de publier.</p>`;
  return `
    <article class="card status-item">
      ${thumb}
      <div class="status-body">
        <div class="status-meta">
          <span class="badge ${tone}">${escapeHtml(label)}</span>
          <small>${escapeHtml(whenOf(post))}</small>
          ${post.state === "PENDING" ? `<button type="button" class="btn btn-sm btn-ghost" data-status-cancel="${escapeHtml(post.id)}">Annuler</button>` : ""}
        </div>
        <p class="status-what">${escapeHtml(whatOf(post))}</p>
        ${text}
        ${post.error && post.state !== "SENT" ? `<p class="status-error">${escapeHtml(post.error)}</p>` : ""}
      </div>
    </article>`;
}

function renderSettings() {
  $("#status-enabled").checked = settings.enabled;
  $("#status-products").checked = settings.newProducts;
  $("#status-promos").checked = settings.promos;
  $("#status-products").disabled = !settings.enabled;
  $("#status-promos").disabled = !settings.enabled;
  $("#status-kinds").classList.toggle("is-disabled", !settings.enabled);
}

function renderQuota() {
  const left = Math.max(0, limits.perDay - postedToday);
  $("#status-quota").textContent = left ? `Encore ${left} statut${left > 1 ? "s" : ""} possible${left > 1 ? "s" : ""} aujourd'hui.` : "Limite du jour atteinte : réessayez demain.";
  $("#status-submit").disabled = !left;
}

function renderPosts(posts) {
  const list = $("#status-list");
  list.innerHTML = posts.slice(0, 9).map(postMarkup).join("");
  $$("[data-status-cancel]", list).forEach((button) => {
    button.onclick = () => cancel(button.dataset.statusCancel);
  });
}

function renderProducts(products) {
  const select = $("#status-product");
  const current = select.value;
  const options = products
    .filter((product) => product.active !== false && !product.outOfStock)
    .map((product) => `<option value="${escapeHtml(product.id)}">${escapeHtml(product.name)}${product.price ? ` · ${escapeHtml(product.price)}` : ""}</option>`);
  select.innerHTML = `<option value="">Aucun : texte seul</option>${options.join("")}`;
  if (current && [...select.options].some((option) => option.value === current)) select.value = current;
}

export async function loadStatusPanel() {
  const section = $("#status-section");
  if (!section || !getState().organizationId) return;
  try {
    const [data, catalog] = await Promise.all([api(base()), api(`${orgPath()}/products`).catch(() => ({ products: [] }))]);
    settings = data.settings;
    limits = data.limits;
    postedToday = data.postedToday;
    $("#status-per-day").textContent = String(limits.perDay);
    $("#status-audience").textContent = String(limits.audience);
    renderSettings();
    renderQuota();
    renderPosts(data.posts);
    renderProducts(catalog.products || []);
    section.hidden = false;
  } catch {
    section.hidden = true;
  }
}

async function saveSettings(patch) {
  const previous = { ...settings };
  settings = { ...settings, ...patch };
  renderSettings();
  try {
    ({ settings } = await api(`${base()}/settings`, { method: "PUT", body: JSON.stringify(patch) }));
    renderSettings();
    if ("enabled" in patch) {
      showToast(patch.enabled ? "Statut automatique activé : vos prochaines nouveautés seront publiées sur votre statut." : "Statut automatique arrêté.", "success");
      await loadStatusPanel();
    }
  } catch (error) {
    settings = previous;
    renderSettings();
    showToast(error.message, "error");
  }
}

async function publish(event) {
  event.preventDefault();
  if (publishing) return;
  const text = $("#status-text").value.trim();
  const productId = $("#status-product").value || null;
  if (!text && !productId) {
    showToast("Écrivez un texte ou choisissez un produit à publier.", "error");
    return $("#status-text").focus();
  }
  const confirmed = await confirmDialog({
    title: "Publier sur votre statut ?",
    message: "Vos clients le verront pendant 24 heures. Un statut publié ne peut être retiré que depuis votre téléphone.",
    confirmLabel: "Publier",
    iconName: "send",
  });
  if (!confirmed) return;
  publishing = true;
  const button = $("#status-submit");
  button.disabled = true;
  try {
    const { post } = await api(`${base()}/posts`, { method: "POST", body: JSON.stringify({ text: text || null, productId }) });
    $("#status-text").value = "";
    $("#status-product").value = "";
    showToast(post.audience ? `Publié sur votre statut : visible par ${post.audience} client${post.audience > 1 ? "s" : ""} au plus.` : "Publié sur votre statut.", "success");
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    publishing = false;
    await loadStatusPanel();
  }
}

async function cancel(id) {
  try {
    await api(`${base()}/posts/${id}`, { method: "DELETE" });
    showToast("Publication annulée.", "success");
  } catch (error) {
    showToast(error.message, "error");
  }
  await loadStatusPanel();
}

export function initStatusPanel() {
  if (!$("#status-section")) return;
  $("#status-enabled").addEventListener("change", (event) => void saveSettings({ enabled: event.target.checked }));
  $("#status-products").addEventListener("change", (event) => void saveSettings({ newProducts: event.target.checked }));
  $("#status-promos").addEventListener("change", (event) => void saveSettings({ promos: event.target.checked }));
  $("#status-form").addEventListener("submit", publish);
}
