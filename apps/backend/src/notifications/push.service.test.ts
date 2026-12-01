import { describe, expect, it } from "vitest";
import { buildPayload, categoriesForRole, customerLabel, readPreferences, wantsCategory } from "./push.service.js";

describe("notifications push : qui reçoit quoi", () => {
  it("le propriétaire peut tout recevoir, un employé seulement ce qui concerne les clients", () => {
    expect(categoriesForRole("ADMIN").map((category) => category.key)).toEqual(["conversations", "payments", "orders", "appointments", "assistant", "billing"]);
    expect(categoriesForRole("AGENT").map((category) => category.key)).toEqual(["conversations", "payments", "orders", "appointments"]);
    expect(wantsCategory("AGENT", {}, "billing")).toBe(false);
    expect(wantsCategory("AGENT", {}, "assistant")).toBe(false);
    expect(wantsCategory("AGENT", {}, "orders")).toBe(true);
  });

  it("tout est reçu par défaut ; une catégorie coupée ne l'est plus", () => {
    expect(wantsCategory("ADMIN", {}, "billing")).toBe(true);
    expect(wantsCategory("ADMIN", { billing: false }, "billing")).toBe(false);
    expect(wantsCategory("ADMIN", { billing: false }, "orders")).toBe(true);
  });

  it("ignore les préférences abîmées ou inconnues", () => {
    expect(readPreferences(null)).toEqual({});
    expect(readPreferences(["orders"])).toEqual({});
    expect(readPreferences({ orders: false, inconnu: false, billing: "non" })).toEqual({ orders: false });
  });
});

describe("notifications push : contenu", () => {
  it("raccourcit un texte trop long et garde la page à ouvrir", () => {
    const payload = JSON.parse(buildPayload({ category: "orders", title: "T".repeat(120), body: `ligne 1\n\nligne 2 ${"x".repeat(400)}`, url: "#/commandes" }));
    expect(payload.title).toHaveLength(80);
    expect(payload.title.endsWith("…")).toBe(true);
    expect(payload.body.length).toBeLessThanOrEqual(240);
    expect(payload.body.startsWith("ligne 1 ligne 2")).toBe(true);
    expect(payload).toMatchObject({ url: "#/commandes", tag: "orders", category: "orders" });
  });

  it("désigne le client par son nom, sinon son numéro", () => {
    expect(customerLabel("  Aïcha Bello ", "237690000000")).toBe("Aïcha Bello");
    expect(customerLabel(null, "237 690 00 00 00")).toBe("+237690000000");
    expect(customerLabel("", null)).toBe("Un client");
  });
});
