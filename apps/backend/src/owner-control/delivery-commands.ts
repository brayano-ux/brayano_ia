import { z } from "zod";
import { prisma } from "../database/client.js";
import { changeOrderStatus, findOrderByCustomer, listCouriers } from "../orders/delivery.service.js";
import { formatAmount } from "../orders/order-logic.js";

/**
 * Livraisons par WhatsApp : « la commande de Paul part avec Jean », « Paul est livré ».
 * L'IA ne lit que les noms ; le serveur retrouve la commande et le livreur, puis prévient le client.
 */

const name = z.string().trim().min(1).max(60);

export const deliveryActionSchemas = [
  z.object({ type: z.literal("ship_order"), customer: name, courier: name.nullish() }),
  z.object({ type: z.literal("deliver_order"), customer: name }),
] as const;

export type DeliveryAction = z.infer<(typeof deliveryActionSchemas)[0]> | z.infer<(typeof deliveryActionSchemas)[1]>;

export const DELIVERY_ACTION_TYPES = new Set(["ship_order", "deliver_order"]);

export const DELIVERY_PROMPT = `- {"type":"ship_order","customer":"Paul","courier":"Jean"} : LIVRAISON, la commande d'un client part en livraison (« la commande de Paul est en route », « Jean livre Awa »). "courier" = le nom du livreur s'il est dit, sinon null.
- {"type":"deliver_order","customer":"Paul"} : la commande d'un client a été livrée (« Paul est livré », « commande de Awa livrée »).`;

const normalize = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

function orderLine(order: { customerName: string; items: unknown; total: number | null }) {
  const items = (Array.isArray(order.items) ? order.items : [])
    .map((line) => line as { quantity?: unknown; name?: unknown })
    .map((line) => `${typeof line.quantity === "number" ? line.quantity : 1} × ${typeof line.name === "string" ? line.name : "article"}`)
    .join(", ");
  return `*${order.customerName}* : ${items}${order.total ? ` — ${formatAmount(order.total)}` : ""}`;
}

export async function executeDeliveryAction(scope: { organizationId: string; now: Date }, action: DeliveryAction): Promise<string> {
  const { organizationId, now } = scope;
  const statuses = action.type === "ship_order" ? (["NEW", "CONFIRMED"] as const) : (["NEW", "CONFIRMED", "SHIPPED"] as const);
  const candidates = await findOrderByCustomer(organizationId, action.customer, [...statuses]);
  if (!candidates.length) {
    return `❓ Je ne trouve aucune commande ${action.type === "ship_order" ? "à livrer" : "en cours"} pour « ${action.customer} ». Écrivez « commandes à traiter » pour voir la liste.`;
  }
  const names = new Set(candidates.map((order) => normalize(order.customerName)));
  if (names.size > 1) {
    return `❓ Plusieurs clients correspondent :\n${candidates.map((order) => `• ${orderLine(order)}`).join("\n")}\nRedonnez le nom complet.`;
  }
  const order = candidates[0]!;

  if (action.type === "deliver_order") {
    const { customerNotified } = await changeOrderStatus(organizationId, order.id, { status: "DELIVERED" }, now);
    return `📦 Commande livrée : ${orderLine(order)}.${order.paymentStatus === "UNPAID" ? "\nPensez à noter le paiement s'il a été encaissé." : ""}${customerNotified ? "\nLe client a été remercié sur WhatsApp." : ""}`;
  }

  let courierId: string | undefined;
  let courierName: string | null = null;
  if (action.courier) {
    const couriers = await listCouriers(organizationId);
    const wanted = normalize(action.courier);
    const matches = couriers.filter((courier) => normalize(courier.name).includes(wanted));
    if (matches.length === 1) {
      courierId = matches[0]!.id;
      courierName = matches[0]!.name;
    } else if (matches.length > 1) {
      return `❓ Plusieurs livreurs s'appellent ainsi : ${matches.map((courier) => courier.name).join(", ")}. Redonnez le nom complet.`;
    } else {
      // Livreur inconnu : on l'ajoute à la liste, sans numéro (le propriétaire peut le compléter dans le tableau de bord).
      const created = await prisma.courier.create({ data: { organizationId, name: action.courier.trim().slice(0, 60) }, select: { id: true, name: true } });
      courierId = created.id;
      courierName = created.name;
    }
  }
  const { customerNotified } = await changeOrderStatus(organizationId, order.id, { status: "SHIPPED", ...(courierId ? { courierId } : {}) }, now);
  return `🛵 Commande en route${courierName ? ` avec *${courierName}*` : ""} : ${orderLine(order)}.${order.deliveryAddress ? `\nAdresse : ${order.deliveryAddress}` : ""}${customerNotified ? "\nLe client a été prévenu sur WhatsApp." : ""}\nÉcrivez « ${order.customerName.split(/\s+/)[0]} livré » quand c'est fait.`;
}
