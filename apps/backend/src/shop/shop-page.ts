import { formatAmount, parsePrice, type OrderLine } from "../orders/order-logic.js";
import { cutText } from "./shop-rules.js";

/**
 * Pages publiques de la boutique, rendues par le serveur : légères (téléphone d'entrée de gamme, réseau 3G), sans
 * aucune ressource externe hormis les photos des produits. Le script est minuscule et autorisé par un nonce (CSP).
 */

export interface ShopPageProduct {
  id: string;
  name: string;
  description: string;
  category: string | null;
  price: string | null;
  imageUrl: string | null;
  outOfStock: boolean;
  /** Stock suivi : la quantité commandable est plafonnée, et « Plus que N » s'affiche quand il en reste peu. */
  stockQuantity?: number | null;
  lowStockAlert?: number;
}

/** « Plus que 2 » : seulement quand il en reste peu (seuil d'alerte de l'article, au moins 1, au plus 5). */
export function fewLeftLabel(product: Pick<ShopPageProduct, "stockQuantity" | "lowStockAlert">): string | null {
  const left = product.stockQuantity;
  if (left == null || left <= 0) return null;
  return left <= Math.min(5, Math.max(1, product.lowStockAlert ?? 3)) ? `Plus que ${left}` : null;
}

function isSoldOut(product: Pick<ShopPageProduct, "outOfStock" | "stockQuantity">) {
  return product.outOfStock || product.stockQuantity === 0;
}

export interface ShopPageData {
  shopName: string;
  slug: string;
  url: string;
  description: string | null;
  deliveryInfo: string | null;
  products: ShopPageProduct[];
  /** Numéro wa.me de la boutique (pour la question « écrivez-nous »). */
  phone: string | null;
  /** Avis des clients (moyenne et derniers commentaires), s'il y en a. */
  reviews?: { average: number; count: number; latest: Array<{ name: string; rating: number; comment: string | null }> } | null;
  /** Au moins un code promo en cours : le champ « Code promo » apparaît dans le formulaire. */
  promoEnabled?: boolean;
}

function starsText(rating: number): string {
  const full = Math.round(rating);
  return "★".repeat(full) + "☆".repeat(Math.max(0, 5 - full));
}

function reviewsBlock(reviews: ShopPageData["reviews"]): string {
  if (!reviews?.count) return "";
  const average = reviews.average.toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const items = reviews.latest
    .filter((review) => review.comment)
    .map((review) => `<li><span class="stars" aria-label="${review.rating} sur 5">${starsText(review.rating)}</span> <b>${escapeHtml(cutText(review.name, 30))}</b><br>${escapeHtml(cutText(review.comment!, 220))}</li>`)
    .join("");
  return `<section class="reviews wrap" aria-label="Avis des clients"><p class="score"><span class="stars">${starsText(reviews.average)}</span> <b>${average}/5</b> <span class="muted">· ${reviews.count} avis client${reviews.count > 1 ? "s" : ""}</span></p>${items ? `<ul>${items}</ul>` : ""}</section>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** Seules les photos en http(s) sont affichées (jamais javascript:, data: d'un tiers…). */
function safeImage(url: string | null): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

export function shopContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    "img-src https: http: data:",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const STYLES = `
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f7f7f5;color:#14171f;-webkit-font-smoothing:antialiased}
header{background:#fff}header .wrap{padding:28px 16px 22px;display:flex;gap:14px;align-items:center}
.logo{flex:none;width:52px;height:52px;border-radius:50%;background:#128c7e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700}
h1{margin:0;font-size:22px;letter-spacing:-.01em}header .muted{margin:2px 0 0}
.muted{color:#5b6475;font-size:14px;margin:4px 0 0}.wrap{max-width:960px;margin:0 auto}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;padding:20px 16px}
@media(min-width:700px){.grid{grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:20px}}
.card{background:#fff;border-radius:18px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 1px 2px rgba(20,23,31,.04),0 6px 20px -10px rgba(20,23,31,.12);transition:box-shadow .2s,transform .2s}
.card.picked{box-shadow:0 0 0 2px #128c7e,0 6px 20px -10px rgba(18,140,126,.4)}.card img{width:100%;aspect-ratio:1;object-fit:cover;background:#f0efeb;display:block}
.noimg{aspect-ratio:1;background:linear-gradient(135deg,#f3f1ec,#e9efee);display:flex;align-items:center;justify-content:center;font-size:40px}
.body{padding:12px 12px 14px;display:flex;flex-direction:column;gap:6px;flex:1}.name{font-weight:600;font-size:15px}
.price{font-weight:700;color:#128c7e}.desc{font-size:13px;color:#5b6475}.out{font-size:13px;color:#b42318;font-weight:600}.few{font-size:12px;color:#b54708;font-weight:600}
.qty{display:flex;align-items:center;justify-content:space-between;margin-top:auto;gap:8px}
.qty button{width:40px;height:40px;border-radius:50%;border:1px solid #e1e4e8;cursor:pointer;background:#fff;font-size:22px;line-height:1;color:#14171f}
.qty button.plus{background:#128c7e;border-color:#128c7e;color:#fff}.qty output{min-width:24px;text-align:center;font-weight:700}
form,.panel{background:#fff;margin:8px 16px 120px;padding:20px;border-radius:18px;display:grid;gap:14px;box-shadow:0 1px 2px rgba(20,23,31,.04),0 6px 20px -10px rgba(20,23,31,.12)}
@media(min-width:700px){form,.panel{max-width:600px;margin:8px auto 120px}}
form h2,.panel h2{margin:0;font-size:18px}
label{display:grid;gap:6px;font-weight:600;font-size:14px}label .muted{font-weight:400;font-size:13px}
input,textarea{font:inherit;padding:12px 14px;border:1px solid #e1e4e8;border-radius:12px;width:100%;background:#fbfbfa}
input:focus,textarea:focus{outline:none;border-color:#128c7e;box-shadow:0 0 0 3px rgba(18,140,126,.15);background:#fff}
.trap{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.bar{position:fixed;left:0;right:0;bottom:0;background:rgba(255,255,255,.94);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);box-shadow:0 -6px 20px -12px rgba(20,23,31,.2);padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
.bar .wrap{display:flex;align-items:center;gap:12px;justify-content:space-between}.summary{font-weight:700}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:999px;padding:14px 20px;font:inherit;font-weight:700;background:#25d366;color:#06301a;text-decoration:none;cursor:pointer}
.btn[disabled]{opacity:.55}.error{color:#b42318;font-weight:600;margin:0}.empty{padding:32px 16px;text-align:center}
.lines{list-style:none;padding:0;margin:12px 0;display:grid;gap:6px}.promo{color:#128c7e;font-weight:600;margin:0 0 6px}.ref{font-family:ui-monospace,monospace;font-weight:700;font-size:18px}
footer{text-align:center;font-size:12px;color:#8a93a3;padding:16px 16px 140px}
.reviews{padding:16px 16px 0}.reviews .score{margin:12px 0 0;font-size:15px}.stars{color:#f5a524;letter-spacing:1px}
.reviews ul{list-style:none;padding:0;margin:10px 0 0;display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory}
.reviews li{flex:0 0 min(80%,280px);scroll-snap-align:start;background:#fff;border-radius:16px;box-shadow:0 1px 2px rgba(20,23,31,.04),0 6px 20px -12px rgba(20,23,31,.12);padding:12px;font-size:14px}
`;

function productCard(product: ShopPageProduct): string {
  const image = safeImage(product.imageUrl);
  const price = parsePrice(product.price);
  const fewLeft = fewLeftLabel(product);
  const max = product.stockQuantity != null && product.stockQuantity > 0 ? Math.min(99, product.stockQuantity) : null;
  return `<article class="card" data-id="${escapeHtml(product.id)}" data-price="${price ?? ""}"${max !== null ? ` data-max="${max}"` : ""}>
  ${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" loading="lazy" decoding="async">` : '<div class="noimg" aria-hidden="true">🛍️</div>'}
  <div class="body">
    <span class="name">${escapeHtml(cutText(product.name, 80))}</span>
    ${product.price ? `<span class="price">${escapeHtml(cutText(product.price, 40))}</span>` : '<span class="muted">Prix sur demande</span>'}
    ${product.description ? `<span class="desc">${escapeHtml(cutText(product.description, 120))}</span>` : ""}
    ${fewLeft && !isSoldOut(product) ? `<span class="few">${escapeHtml(fewLeft)}</span>` : ""}
    ${isSoldOut(product)
      ? '<span class="out">En rupture de stock</span>'
      : `<div class="qty"><button type="button" class="minus" aria-label="Retirer un ${escapeHtml(cutText(product.name, 40))}">−</button><output aria-live="polite">0</output><button type="button" class="plus" aria-label="Ajouter un ${escapeHtml(cutText(product.name, 40))}">+</button></div>`}
  </div>
</article>`;
}

function shell(input: { title: string; nonce: string; body: string; meta?: string; script?: string }): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.title)}</title><meta name="robots" content="noindex">${input.meta ?? ""}
<style nonce="${input.nonce}">${STYLES}</style></head>
<body>${input.body}${input.script ? `<script nonce="${input.nonce}">${input.script}</script>` : ""}</body></html>`;
}

/** Le panier se calcule dans le navigateur, mais le serveur revérifie tout (prix, ruptures) à la création. */
const SHOP_SCRIPT = `
(function(){var q={};var cards=document.querySelectorAll('.card[data-id]');var fmt=new Intl.NumberFormat('fr-FR');
function refresh(){var n=0,t=0,unknown=false;cards.forEach(function(c){var k=q[c.dataset.id]||0;var o=c.querySelector('output');if(o)o.textContent=k;c.classList.toggle('picked',k>0);if(k>0){n+=k;if(c.dataset.price)t+=Number(c.dataset.price)*k;else unknown=true;}});
document.getElementById('summary').textContent=n?(n+' article'+(n>1?'s':'')+(unknown?' · total à confirmer':' · '+fmt.format(t).replace(/\\u202f|\\u00a0/g,' ')+' FCFA')):'Votre panier est vide';}
cards.forEach(function(c){var id=c.dataset.id;var p=c.querySelector('.plus'),m=c.querySelector('.minus');var max=Number(c.dataset.max)||99;if(p)p.addEventListener('click',function(){q[id]=Math.min(max,(q[id]||0)+1);refresh();});if(m)m.addEventListener('click',function(){q[id]=Math.max(0,(q[id]||0)-1);refresh();});});
var form=document.getElementById('order');var err=document.getElementById('error');var btn=document.getElementById('submit');var busy=false;
document.getElementById('go').addEventListener('click',function(){form.scrollIntoView({behavior:'smooth'});var f=form.querySelector('input');if(f)f.focus({preventScroll:true});});
form.addEventListener('submit',function(e){e.preventDefault();if(busy)return;var items=Object.keys(q).filter(function(k){return q[k]>0;}).map(function(k){return{productId:k,quantity:q[k]};});
if(!items.length){err.textContent='Choisissez au moins un article (appuyez sur +).';return;}busy=true;btn.disabled=true;err.textContent='';
var base=location.pathname.replace(/\\/$/,'');var data={items:items,name:form.name.value,address:form.address.value,notes:form.notes.value,promo:form.promo?form.promo.value:'',website:form.website.value};
fetch(base+'/panier',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}).then(function(r){return r.json().then(function(b){return{ok:r.ok,b:b};});})
.then(function(res){if(res.ok&&res.b.ref){location.assign(base+'/panier/'+encodeURIComponent(res.b.ref)+'?k='+encodeURIComponent(res.b.token));return;}throw new Error(res.b.message||'Panier non créé. Réessayez.');})
.catch(function(x){err.textContent=x.message&&x.message!=='Failed to fetch'?x.message:'Connexion impossible. Vérifiez votre réseau et réessayez.';busy=false;btn.disabled=false;});});refresh();})();`;

export function renderShopPage(data: ShopPageData, nonce: string): string {
  const orderable = data.products.filter((product) => !isSoldOut(product));
  const firstImage = data.products.map((product) => safeImage(product.imageUrl)).find(Boolean);
  const description = data.description || `Commandez chez ${data.shopName} en quelques secondes, livraison et paiement à la réception.`;
  const meta = `
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:type" content="website"><meta property="og:title" content="${escapeHtml(data.shopName)}">
<meta property="og:description" content="${escapeHtml(description)}"><meta property="og:url" content="${escapeHtml(data.url)}">
${firstImage ? `<meta property="og:image" content="${escapeHtml(firstImage)}">` : ""}`;
  const contact = data.phone
    ? `<a class="btn" href="https://wa.me/${escapeHtml(data.phone)}">Écrire sur WhatsApp</a>`
    : "";
  const initial = Array.from(data.shopName.trim())[0]?.toUpperCase() ?? "";
  const header = `<header><div class="wrap"><span class="logo" aria-hidden="true">${escapeHtml(initial)}</span><div><h1>${escapeHtml(data.shopName)}</h1>
${data.description ? `<p class="muted">${escapeHtml(data.description)}</p>` : ""}
${data.deliveryInfo ? `<p class="muted">🚚 ${escapeHtml(data.deliveryInfo)}</p>` : ""}</div></div></header>${reviewsBlock(data.reviews)}`;

  if (!orderable.length) {
    return shell({
      title: data.shopName,
      nonce,
      meta,
      body: `${header}<main class="wrap">${data.products.length ? `<div class="grid">${data.products.map(productCard).join("")}</div>` : ""}
<div class="empty"><p>Aucun article disponible à la commande pour le moment.</p>${contact}</div></main>`,
    });
  }

  return shell({
    title: data.shopName,
    nonce,
    meta,
    body: `${header}<main class="wrap">
<div class="grid">${data.products.map(productCard).join("")}</div>
<form id="order" novalidate>
  <strong>Livraison</strong>
  <label>Votre nom<input name="name" autocomplete="name" maxlength="80" required></label>
  <label>Quartier ou adresse de livraison<input name="address" autocomplete="street-address" maxlength="200" required placeholder="Ex. Akwa, près de la pharmacie"></label>
  <label><span>Précision <span class="muted">(facultatif)</span></span><textarea name="notes" rows="2" maxlength="300" placeholder="Taille, couleur, heure de passage…"></textarea></label>
  ${data.promoEnabled ? '<label><span>Code promo <span class="muted">(facultatif)</span></span><input name="promo" maxlength="30" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Ex. NOEL10"></label>' : ""}
  <div class="trap" aria-hidden="true"><label>Site web<input name="website" tabindex="-1" autocomplete="off"></label></div>
  <p class="error" id="error" role="alert"></p>
  <button class="btn" id="submit" type="submit">Commander sur WhatsApp</button>
  <p class="muted">Vous vérifiez votre commande, puis WhatsApp s'ouvre avec le message déjà écrit : il suffit d'appuyer sur Envoyer.</p>
</form></main>
<div class="bar"><div class="wrap"><span class="summary" id="summary">Votre panier est vide</span><button class="btn" id="go" type="button">Commander</button></div></div>
<footer>Boutique propulsée par Brayano IA</footer>`,
    script: SHOP_SCRIPT,
  });
}

export function renderCartPage(input: {
  shopName: string;
  shopUrl: string;
  ref: string;
  items: OrderLine[];
  total: number | null;
  promoCode?: string | null;
  discount?: number | null;
  deliveryAddress: string;
  whatsappLink: string | null;
  used: boolean;
  expired: boolean;
}, nonce: string): string {
  const lines = input.items.map((line) => `<li>${line.quantity} × ${escapeHtml(line.name)}${line.lineTotal !== null ? ` — ${escapeHtml(formatAmount(line.lineTotal))}` : ""}</li>`).join("");
  const action = input.used
    ? "<p><strong>✅ Commande déjà envoyée.</strong> La boutique vous répond sur WhatsApp.</p>"
    : input.expired
      ? `<p class="error">Ce panier a expiré. <a href="${escapeHtml(input.shopUrl)}">Refaites-le ici</a>.</p>`
      : input.whatsappLink
        ? `<a class="btn" href="${escapeHtml(input.whatsappLink)}">Envoyer ma commande sur WhatsApp</a>
<p class="muted">Le message est déjà écrit avec la référence <span class="ref">${escapeHtml(input.ref)}</span> : appuyez simplement sur Envoyer dans WhatsApp.</p>`
        : `<p class="error">Cette boutique n'a pas encore de numéro WhatsApp relié. Notez la référence <span class="ref">${escapeHtml(input.ref)}</span> et contactez-la.</p>`;
  return shell({
    title: `Panier ${input.ref} · ${input.shopName}`,
    nonce,
    body: `<header><div class="wrap"><h1>Votre panier est prêt</h1><p class="muted">${escapeHtml(input.shopName)}</p></div></header>
<main class="wrap"><section class="panel"><ul class="lines">${lines}</ul>
${input.promoCode ? `<p class="promo">🎁 Code ${escapeHtml(input.promoCode)}${input.discount != null ? ` : -${escapeHtml(formatAmount(input.discount))}` : " : réduction appliquée par la boutique"}</p>` : ""}
${input.total !== null ? `<strong>Total : ${escapeHtml(formatAmount(input.total))}</strong>` : '<strong>Total à confirmer par la boutique</strong>'}
<p class="muted">📍 ${escapeHtml(input.deliveryAddress)}</p>${action}
<p><a href="${escapeHtml(input.shopUrl)}">← Retour à la boutique</a></p></section></main>`,
  });
}

export function renderShopMessagePage(title: string, text: string, nonce: string): string {
  return shell({ title, nonce, body: `<main class="wrap empty"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main>` });
}
