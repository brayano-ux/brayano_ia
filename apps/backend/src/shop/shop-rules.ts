import { randomBytes, randomInt } from "node:crypto";

/**
 * Règles pures de la boutique en ligne : adresse publique (« slug »), référence de panier, textes saisis par un
 * visiteur anonyme. Aucune base de données ici (testé dans shop-rules.test.ts).
 */

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
/** Adresses réservées : pages du site ou mots qui prêteraient à confusion. */
const RESERVED_SLUGS = new Set(["admin", "app", "api", "boutique", "boutiques", "brayano", "brayanoia", "panier", "aide", "support", "login", "connexion", "media", "static", "www"]);

/** « Boutique Awa & Fils » → « boutique-awa-fils ». */
export function slugify(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

export function slugProblem(slug: string): string | null {
  if (!SLUG_PATTERN.test(slug) || slug.includes("--")) {
    return "L'adresse doit faire 3 à 40 caractères : lettres minuscules sans accent, chiffres et tirets (ex. boutique-awa).";
  }
  if (RESERVED_SLUGS.has(slug)) return "Cette adresse est réservée. Choisissez-en une autre.";
  return null;
}

/** Lettres et chiffres sans ambiguïté à l'écrit (pas de 0/O, 1/I/L). */
const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const REF_PATTERN = /\bB-([2-9A-HJ-NP-Z]{6})\b/i;

export function generateShopRef(): string {
  let code = "";
  for (let index = 0; index < 6; index += 1) code += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return `B-${code}`;
}

/** Référence « B-XXXXXX » présente dans un message (le client peut l'avoir retapée en minuscules). */
export function findShopRef(text: string | null | undefined): string | null {
  const match = REF_PATTERN.exec(text ?? "");
  return match ? `B-${match[1]!.toUpperCase()}` : null;
}

export function generateViewToken(): string {
  return randomBytes(12).toString("base64url");
}

/** Coupe sans jamais séparer un émoji (paire de substitution) : un texte coupé au milieu casse encodeURIComponent. */
export function cutText(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/** Texte saisi par un visiteur : sans caractères de contrôle, espaces resserrés, longueur bornée. */
export function cleanVisitorText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, max).join("");
}

/** Numéro pour un lien wa.me : chiffres seulement, indicatif compris (« +237 6 90… » → « 2376 90… »). */
export function waNumber(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export function waLink(phone: string, text: string): string {
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}
