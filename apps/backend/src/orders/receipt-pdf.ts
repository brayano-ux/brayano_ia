import { formatAmount } from "./order-logic.js";

/**
 * Reçu de commande en PDF, écrit à la main (sans dépendance) : une page A4 avec les polices standard Helvetica
 * qu'affiche tout lecteur PDF. Rien à installer sur le serveur, et aucun risque de police manquante.
 *
 * Le texte est encodé en WinAnsi (français complet : é, è, à, ç, œ, « », €…) ; les émojis et les écritures
 * non latines sont retirés plutôt que d'afficher des carrés.
 */

export interface ReceiptLine {
  quantity: number;
  name: string;
  unitPrice: string | null;
  lineTotal: number | null;
}

export interface ReceiptData {
  business: string;
  businessPhone: string | null;
  number: string;
  /** Date et heure locales déjà mises en forme (« 10 décembre 2026 à 14:05 »). */
  issuedAt: string;
  customer: { name: string; phone: string | null; address: string | null };
  lines: ReceiptLine[];
  /** Total à payer (réduction déjà déduite). */
  total: number | null;
  promo: { code: string; discount: number | null } | null;
  /** « Payée le 10 décembre 2026 · Orange Money » ou « Livrée le … · paiement à la réception ». */
  paymentLine: string;
  paid: boolean;
}

// ------------------------------------------------------------------ encodage et largeur du texte

const WIN_ANSI_EXTRA: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e,
  "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

/** Texte → octets WinAnsi (chaîne « binaire »). Espaces insécables → espace ; caractères impossibles retirés. */
export function toWinAnsi(text: string): string {
  let out = "";
  for (const char of text.normalize("NFC")) {
    if (char === " " || char === " " || char === " " || char === "\t" || char === "\n") { out += " "; continue; }
    const code = char.codePointAt(0)!;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) out += char;
    else if (WIN_ANSI_EXTRA[char] !== undefined) out += String.fromCharCode(WIN_ANSI_EXTRA[char]!);
    else {
      // Lettre accentuée hors WinAnsi (ă, ő…) : sa lettre de base ; le reste (émojis…) est retiré.
      const base = char.normalize("NFD").replace(/[̀-ͯ]/g, "");
      if (base.length === 1 && base.charCodeAt(0) >= 0x20 && base.charCodeAt(0) <= 0x7e) out += base;
    }
  }
  return out.replace(/ {2,}/g, " ").trim();
}

// Largeurs des glyphes Helvetica (1/1000 em), codes 32 à 126.
const HELVETICA = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

type Font = "regular" | "bold";

function glyphWidth(code: number, font: Font): number {
  const table = font === "bold" ? HELVETICA_BOLD : HELVETICA;
  if (code >= 32 && code <= 126) return table[code - 32]!;
  // Lettres accentuées : largeur de leur lettre de base ; ponctuation spéciale : largeur moyenne.
  const base = String.fromCharCode(code).normalize("NFD").replace(/[̀-ͯ]/g, "").charCodeAt(0);
  if (base >= 32 && base <= 126) return table[base - 32]!;
  return 556;
}

/** Largeur en points d'un texte déjà encodé en WinAnsi. */
export function textWidth(encoded: string, size: number, font: Font = "regular"): number {
  let total = 0;
  for (let index = 0; index < encoded.length; index += 1) total += glyphWidth(encoded.charCodeAt(index), font);
  return (total * size) / 1000;
}

/** Coupe un texte encodé pour qu'il tienne dans `max` points (avec « … »). */
export function fitText(encoded: string, max: number, size: number, font: Font = "regular"): string {
  if (textWidth(encoded, size, font) <= max) return encoded;
  const ellipsis = String.fromCharCode(0x85);
  let cut = encoded;
  while (cut.length > 1 && textWidth(cut + ellipsis, size, font) > max) cut = cut.slice(0, -1);
  return cut.trimEnd() + ellipsis;
}

function escapePdf(encoded: string): string {
  return encoded.replace(/[\\()]/g, (match) => `\\${match}`);
}

// ------------------------------------------------------------------ dessin

const PAGE = { width: 595, height: 842, margin: 48 };
const COLORS = {
  ink: "0.078 0.090 0.122",
  muted: "0.36 0.39 0.46",
  line: "0.88 0.89 0.91",
  soft: "0.965 0.969 0.976",
  accent: "0.071 0.549 0.494",
  accentSoft: "0.906 0.961 0.953",
};

class Canvas {
  private ops: string[] = [];

  text(value: string, x: number, y: number, options: { size?: number; font?: Font; color?: string; align?: "left" | "right" | "center"; max?: number } = {}) {
    const size = options.size ?? 10;
    const font = options.font ?? "regular";
    let encoded = toWinAnsi(value);
    if (options.max) encoded = fitText(encoded, options.max, size, font);
    if (!encoded) return;
    const width = textWidth(encoded, size, font);
    const left = options.align === "right" ? x - width : options.align === "center" ? x - width / 2 : x;
    this.ops.push(`BT ${options.color ?? COLORS.ink} rg /${font === "bold" ? "F2" : "F1"} ${size} Tf ${left.toFixed(2)} ${y.toFixed(2)} Td (${escapePdf(encoded)}) Tj ET`);
  }

  rect(x: number, y: number, width: number, height: number, color: string) {
    this.ops.push(`${color} rg ${x.toFixed(2)} ${y.toFixed(2)} ${width.toFixed(2)} ${height.toFixed(2)} re f`);
  }

  line(x1: number, y1: number, x2: number, y2: number, color = COLORS.line, width = 0.8) {
    this.ops.push(`${color} RG ${width} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }

  content() {
    return this.ops.join("\n");
  }
}

const MAX_LINES = 22;

function drawReceipt(data: ReceiptData): string {
  const canvas = new Canvas();
  const { margin, width } = PAGE;
  const right = width - margin;
  let y = PAGE.height - margin;

  // En-tête : l'entreprise à gauche, « REÇU » et son numéro à droite.
  canvas.rect(0, PAGE.height - 6, width, 6, COLORS.accent);
  canvas.text(data.business, margin, y - 14, { size: 20, font: "bold", max: 300 });
  if (data.businessPhone) canvas.text(`WhatsApp : ${data.businessPhone}`, margin, y - 32, { size: 10, color: COLORS.muted });
  canvas.text("REÇU", right, y - 14, { size: 20, font: "bold", color: COLORS.accent, align: "right" });
  canvas.text(`N° ${data.number}`, right, y - 32, { size: 10, color: COLORS.muted, align: "right" });
  canvas.text(data.issuedAt, right, y - 46, { size: 10, color: COLORS.muted, align: "right" });
  y -= 76;

  // Client.
  canvas.rect(margin, y - 62, width - margin * 2, 62, COLORS.soft);
  canvas.text("CLIENT", margin + 14, y - 18, { size: 8, font: "bold", color: COLORS.muted });
  canvas.text(data.customer.name, margin + 14, y - 34, { size: 12, font: "bold", max: 240 });
  const contact = [data.customer.phone, data.customer.address].filter(Boolean).join("  ·  ");
  if (contact) canvas.text(contact, margin + 14, y - 50, { size: 10, color: COLORS.muted, max: width - margin * 2 - 28 });
  y -= 90;

  // Tableau des articles.
  const columns = { qty: margin + 4, name: margin + 44, unit: right - 120, amount: right - 4 };
  canvas.text("QTÉ", columns.qty, y, { size: 8, font: "bold", color: COLORS.muted });
  canvas.text("ARTICLE", columns.name, y, { size: 8, font: "bold", color: COLORS.muted });
  canvas.text("PRIX UNITAIRE", columns.unit, y, { size: 8, font: "bold", color: COLORS.muted, align: "right" });
  canvas.text("MONTANT", columns.amount, y, { size: 8, font: "bold", color: COLORS.muted, align: "right" });
  y -= 10;
  canvas.line(margin, y, right, y, COLORS.ink, 0.8);
  y -= 18;

  const shown = data.lines.length > MAX_LINES ? data.lines.slice(0, MAX_LINES - 1) : data.lines;
  for (const line of shown) {
    canvas.text(String(line.quantity), columns.qty, y, { size: 10 });
    canvas.text(line.name, columns.name, y, { size: 10, max: columns.unit - columns.name - 90 });
    if (line.unitPrice) canvas.text(line.unitPrice, columns.unit, y, { size: 10, color: COLORS.muted, align: "right", max: 110 });
    canvas.text(line.lineTotal !== null ? formatAmount(line.lineTotal) : "-", columns.amount, y, { size: 10, align: "right" });
    y -= 10;
    canvas.line(margin, y, right, y);
    y -= 18;
  }
  if (shown.length < data.lines.length) {
    const rest = data.lines.length - shown.length;
    canvas.text(`… et ${rest} autre${rest > 1 ? "s" : ""} article${rest > 1 ? "s" : ""}`, columns.name, y, { size: 10, color: COLORS.muted });
    y -= 28;
  }

  // Totaux.
  y -= 4;
  const labelX = right - 200;
  if (data.promo) {
    const subtotal = data.total !== null && data.promo.discount !== null ? data.total + data.promo.discount : null;
    if (subtotal !== null) {
      canvas.text("Sous-total", labelX, y, { size: 10, color: COLORS.muted });
      canvas.text(formatAmount(subtotal), columns.amount, y, { size: 10, align: "right" });
      y -= 18;
    }
    canvas.text(`Code promo ${data.promo.code}`, labelX, y, { size: 10, color: COLORS.muted, max: 120 });
    canvas.text(data.promo.discount !== null ? `-${formatAmount(data.promo.discount)}` : "appliqué", columns.amount, y, { size: 10, align: "right", color: COLORS.accent });
    y -= 18;
  }
  y -= 10;
  canvas.rect(labelX - 12, y - 14, right - labelX + 12, 32, COLORS.accentSoft);
  canvas.text("TOTAL", labelX, y - 2, { size: 11, font: "bold" });
  canvas.text(data.total !== null ? formatAmount(data.total) : "À confirmer", columns.amount, y - 2, { size: 14, font: "bold", align: "right" });
  y -= 46;

  // Paiement.
  canvas.text(data.paid ? "PAYÉ" : "PAIEMENT", margin, y, { size: 8, font: "bold", color: data.paid ? COLORS.accent : COLORS.muted });
  canvas.text(data.paymentLine, margin, y - 15, { size: 10, max: width - margin * 2 });

  // Pied de page.
  canvas.line(margin, margin + 30, right, margin + 30);
  canvas.text(`Merci pour votre confiance ! — ${data.business}`, width / 2, margin + 12, { size: 10, align: "center", max: width - margin * 2 });
  canvas.text("Reçu généré par Brayano IA", width / 2, margin - 4, { size: 8, color: COLORS.muted, align: "center" });
  return canvas.content();
}

function pdfDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/** Le fichier PDF complet (une page A4). */
export function buildReceiptPdf(data: ReceiptData, now = new Date()): Buffer {
  const content = drawReceipt(data);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    `<< /Title (${escapePdf(toWinAnsi(`Reçu ${data.number} - ${data.business}`))}) /Producer (Brayano IA) /CreationDate (${pdfDate(now)}) >>`,
  ];
  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** « Recu-Boutique-Awa-1A2B3C4D.pdf » : sans accents ni espaces, pour tous les téléphones. */
export function receiptFileName(business: string, number: string): string {
  const slug = business.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "Boutique";
  return `Recu-${slug}-${number}.pdf`;
}
