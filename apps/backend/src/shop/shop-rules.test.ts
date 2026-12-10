import { describe, expect, it } from "vitest";
import { buildCartMessage, readCartItems } from "./cart.service.js";
import { escapeHtml } from "./shop-page.js";
import { cleanVisitorText, cutText, findShopRef, generateShopRef, slugify, slugProblem, waNumber } from "./shop-rules.js";

const ID = "11111111-1111-4111-8111-111111111111";

describe("règles de la boutique", () => {
  it("adresse publique", () => {
    expect(slugify("Boutique Awa & Fils — Douala")).toBe("boutique-awa-fils-douala");
    expect(slugProblem("boutique-awa")).toBeNull();
    expect(slugProblem("ab")).not.toBeNull();
    expect(slugProblem("Awa")).not.toBeNull();
    expect(slugProblem("a--b")).not.toBeNull();
    expect(slugProblem("admin")).toMatch(/réservée/);
  });

  it("référence de panier : générée sans caractère ambigu, retrouvée dans un message", () => {
    for (let index = 0; index < 50; index += 1) expect(generateShopRef()).toMatch(/^B-[2-9A-HJ-NP-Z]{6}$/);
    expect(findShopRef("Commande B-7K2M9Q\n• 2 × Robe")).toBe("B-7K2M9Q");
    expect(findShopRef("ma commande b-7k2m9q svp")).toBe("B-7K2M9Q");
    expect(findShopRef("B-7K2M90")).toBeNull();
    expect(findShopRef("Bonjour")).toBeNull();
  });

  it("textes : un émoji n'est jamais coupé en deux (le lien WhatsApp resterait valide)", () => {
    const name = `${"a".repeat(38)}👗👗 robe`;
    const cut = cutText(name, 40);
    expect(() => encodeURIComponent(cut)).not.toThrow();
    const message = buildCartMessage({ ref: "B-7K2M9Q", items: [{ productId: ID, name, quantity: 1, unitPrice: null, lineTotal: null }], total: null, customerName: "Awa", deliveryAddress: "Akwa" });
    expect(() => encodeURIComponent(message)).not.toThrow();
    expect(message.startsWith("Commande B-7K2M9Q")).toBe(true);
    expect(cleanVisitorText("  Awa\u0000‮  Ngono ", 80)).toBe("Awa Ngono");
    expect(escapeHtml(`<img src=x onerror="a">`)).toBe("&lt;img src=x onerror=&quot;a&quot;&gt;");
  });

  it("panier : doublons fusionnés (même en majuscules), plafond par article, lignes invalides ignorées", () => {
    expect(readCartItems([
      { productId: ID, quantity: 60 },
      { productId: ID.toUpperCase(), quantity: 60 },
      { productId: "pas-un-id", quantity: 2 },
      { productId: ID.replace(/1/g, "2"), quantity: 0 },
    ])).toEqual([{ productId: ID, quantity: 99 }]);
    expect(readCartItems("n'importe quoi")).toEqual([]);
  });

  it("numéro WhatsApp", () => {
    expect(waNumber("+237 6 90 00 00 01")).toBe("237690000001");
    expect(waNumber("12")).toBeNull();
  });
});
