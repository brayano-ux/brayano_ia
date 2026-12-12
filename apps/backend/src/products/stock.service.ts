import { prisma } from "../database/client.js";
import { notifyOwner } from "../owner-control/owner-alerts.js";

/**
 * Stock en quantités (facultatif, article par article : `stockQuantity` null = stock non suivi).
 *
 * - Chaque commande enregistrée (agent ou boutique) retire ses quantités du stock ; ce qui a réellement été retiré
 *   est noté sur la commande (`stockTaken`) pour être remis en stock si elle est annulée.
 * - À 0, l'article passe en rupture tout seul : l'agent et la boutique ne le vendent plus.
 * - Quand un article passe sous son seuil (3 par défaut) ou s'épuise, le propriétaire est prévenu sur WhatsApp.
 *
 * Les mises à jour sont faites en une requête SQL verrouillant la ligne : deux commandes simultanées ne peuvent
 * pas lire le même stock.
 */

export interface StockLine {
  productId: string;
  quantity: number;
}

export interface StockChange {
  productId: string;
  name: string;
  before: number;
  after: number;
  alertAt: number;
}

/** Lignes d'une commande (JSON) → quantités par article, doublons fusionnés, lignes invalides ignorées. */
export function stockLinesOf(items: unknown): StockLine[] {
  const quantities = new Map<string, number>();
  for (const entry of Array.isArray(items) ? items : []) {
    if (!entry || typeof entry !== "object") continue;
    const productId = (entry as { productId?: unknown }).productId;
    const quantity = Number((entry as { quantity?: unknown }).quantity);
    if (typeof productId !== "string" || !productId || !Number.isInteger(quantity) || quantity < 1) continue;
    quantities.set(productId, (quantities.get(productId) ?? 0) + quantity);
  }
  return [...quantities.entries()].map(([productId, quantity]) => ({ productId, quantity }));
}

/** Ce que mérite une baisse de stock : « épuisé », « stock bas » (on vient de passer le seuil) ou rien. */
export function stockAlertOf(change: Pick<StockChange, "before" | "after" | "alertAt">): "empty" | "low" | null {
  if (change.after <= 0) return change.before > 0 ? "empty" : null;
  if (change.after <= change.alertAt && change.before > change.alertAt) return "low";
  return null;
}

const RESTOCK_HINT = "Quand vous en recevez, écrivez-moi par exemple « j'ai reçu 10 {name} ».";

/** Message au propriétaire pour les articles qui viennent de passer sous leur seuil. Null s'il n'y a rien à dire. */
export function buildStockAlert(changes: StockChange[]): { title: string; body: string } | null {
  const alerts = changes.map((change) => ({ change, kind: stockAlertOf(change) })).filter((entry) => entry.kind !== null);
  if (!alerts.length) return null;
  const hint = RESTOCK_HINT.replace("{name}", alerts[0]!.change.name);
  if (alerts.length === 1) {
    const { change, kind } = alerts[0]!;
    return kind === "empty"
      ? { title: `🚫 Stock épuisé : ${change.name}`, body: `Votre agent ne le vend plus. ${hint}` }
      : { title: `⚠️ Stock bas : plus que ${change.after} × ${change.name}`, body: `Pensez à réapprovisionner. ${hint}` };
  }
  const lines = alerts.map(({ change, kind }) => `• ${change.name} : ${kind === "empty" ? "épuisé (l'agent ne le vend plus)" : `plus que ${change.after}`}`);
  return { title: `⚠️ Stock bas sur ${alerts.length} articles`, body: `${lines.join("\n")}\n${hint}` };
}

type Db = Pick<typeof prisma, "$queryRaw">;

async function decrement(db: Db, organizationId: string, line: StockLine): Promise<StockChange | null> {
  const rows = await db.$queryRaw<Array<{ name: string; before: number; after: number; alert_at: number }>>`
    UPDATE products AS p
    SET stock_quantity = GREATEST(p.stock_quantity - ${line.quantity}::int, 0),
        out_of_stock = p.out_of_stock OR p.stock_quantity - ${line.quantity}::int <= 0
    FROM (
      SELECT id, stock_quantity AS before FROM products
      WHERE id = ${line.productId} AND organization_id = ${organizationId} AND stock_quantity IS NOT NULL
      FOR UPDATE
    ) AS old
    WHERE p.id = old.id
    RETURNING p.name, old.before, p.stock_quantity AS after, p.low_stock_alert AS alert_at`;
  const row = rows[0];
  return row ? { productId: line.productId, name: row.name, before: Number(row.before), after: Number(row.after), alertAt: Number(row.alert_at) } : null;
}

async function increment(db: Db, organizationId: string, line: StockLine): Promise<number | null> {
  // Un article remis en stock après être tombé à 0 redevient disponible.
  const rows = await db.$queryRaw<Array<{ after: number }>>`
    UPDATE products
    SET stock_quantity = stock_quantity + ${line.quantity}::int,
        out_of_stock = CASE WHEN stock_quantity <= 0 AND stock_quantity + ${line.quantity}::int > 0 THEN false ELSE out_of_stock END
    WHERE id = ${line.productId} AND organization_id = ${organizationId} AND stock_quantity IS NOT NULL
    RETURNING stock_quantity AS after`;
  return rows[0] ? Number(rows[0].after) : null;
}

function alertOwner(organizationId: string, changes: StockChange[]) {
  const alert = buildStockAlert(changes);
  if (!alert) return;
  notifyOwner(organizationId, { category: "orders", title: alert.title, body: alert.body, url: "#/produits", tag: `stock-${changes[0]!.productId}` });
}

/**
 * Retire du stock les articles d'une commande qui vient d'être enregistrée (ou réactivée) et prévient le
 * propriétaire si un article passe sous son seuil. Ne lève jamais : la commande compte plus que le stock.
 */
export async function takeStockForOrder(organizationId: string, orderId: string, items: unknown): Promise<StockChange[]> {
  const lines = stockLinesOf(items);
  if (!lines.length) return [];
  try {
    const changes = await prisma.$transaction(async (tx) => {
      const done: StockChange[] = [];
      for (const line of lines) {
        const change = await decrement(tx, organizationId, line);
        if (change) done.push(change);
      }
      const taken = done.map((change) => ({ productId: change.productId, quantity: change.before - change.after })).filter((line) => line.quantity > 0);
      if (taken.length) await tx.order.update({ where: { id: orderId }, data: { stockTaken: taken } });
      return done;
    });
    alertOwner(organizationId, changes);
    return changes;
  } catch (error) {
    console.error(`❌ [stock:${organizationId}] Stock non mis à jour pour la commande ${orderId} :`, error instanceof Error ? error.message : error);
    return [];
  }
}

/** Commande annulée : remet en stock ce qu'elle avait retiré (une seule fois). Ne lève jamais. */
export async function releaseStockForOrder(organizationId: string, orderId: string): Promise<StockLine[]> {
  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ taken: unknown }>>`
        UPDATE orders AS o SET stock_taken = NULL
        FROM (SELECT id, stock_taken FROM orders WHERE id = ${orderId} AND organization_id = ${organizationId} AND stock_taken IS NOT NULL FOR UPDATE) AS old
        WHERE o.id = old.id
        RETURNING old.stock_taken AS taken`;
      const lines = stockLinesOf(rows[0]?.taken);
      for (const line of lines) await increment(tx, organizationId, line);
      return lines;
    });
  } catch (error) {
    console.error(`❌ [stock:${organizationId}] Stock non remis pour la commande ${orderId} :`, error instanceof Error ? error.message : error);
    return [];
  }
}

/**
 * Le propriétaire donne sa quantité (« il me reste 10 robes ») ou ajoute un arrivage (« j'ai reçu 20 robes »).
 * Un article sans stock suivi commence à être compté. À 0 : rupture ; au-dessus : de nouveau disponible.
 */
export async function setProductStock(
  organizationId: string,
  productId: string,
  input: { quantity: number; mode: "set" | "add" },
): Promise<{ before: number | null; after: number } | null> {
  const product = await prisma.product.findFirst({ where: { id: productId, organizationId }, select: { stockQuantity: true } });
  if (!product) return null;
  if (input.mode === "add" && product.stockQuantity !== null) {
    const after = await increment(prisma, organizationId, { productId, quantity: input.quantity });
    if (after !== null) return { before: product.stockQuantity, after };
  }
  const quantity = Math.max(0, Math.floor(input.quantity));
  await prisma.product.updateMany({ where: { id: productId, organizationId }, data: { stockQuantity: quantity, outOfStock: quantity === 0 } });
  return { before: product.stockQuantity, after: quantity };
}

/** Articles suivis à refaire (à leur seuil ou en dessous), les plus urgents d'abord. */
export async function listLowStock(organizationId: string, limit = 20): Promise<Array<{ name: string; quantity: number }>> {
  const products = await prisma.product.findMany({
    where: { organizationId, active: true, stockQuantity: { not: null } },
    select: { name: true, stockQuantity: true, lowStockAlert: true },
    orderBy: { stockQuantity: "asc" },
    take: 200,
  });
  return products
    .filter((product) => (product.stockQuantity ?? 0) <= product.lowStockAlert)
    .slice(0, limit)
    .map((product) => ({ name: product.name, quantity: product.stockQuantity ?? 0 }));
}
