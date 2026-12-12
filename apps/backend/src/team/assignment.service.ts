import { prisma } from "../database/client.js";
import { conversationUrl, customerLabel } from "../notifications/push.service.js";
import { alertTeamMember } from "../owner-control/owner-alerts.js";
import { AppError, NotFoundError, ValidationError } from "../shared/errors.js";

/**
 * Conversations confiées : le propriétaire confie un client à un membre de l'équipe, qui reçoit alors les alertes
 * de ce client (commande, preuve de paiement, demande à parler à une personne, rendez-vous) à sa place.
 * Un employé peut aussi prendre lui-même un client libre (« Je m'en occupe ») ou le rendre.
 */

export interface AssignmentActor {
  userId: string;
  role: "ADMIN" | "AGENT";
}

const assignmentSelect = { id: true, assignedUserId: true, assignedAt: true, assignedUser: { select: { id: true, name: true } } } as const;

export async function assignConversation(organizationId: string, conversationId: string, assigneeId: string | null, actor: AssignmentActor, now = new Date()) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, organizationId },
    select: { ...assignmentSelect, contact: { select: { displayName: true, whatsappJid: true } } },
  });
  if (!conversation) throw new NotFoundError("Conversation introuvable pour cette entreprise.");

  if (actor.role !== "ADMIN") {
    const takes = assigneeId === actor.userId && (!conversation.assignedUserId || conversation.assignedUserId === actor.userId);
    const releases = assigneeId === null && conversation.assignedUserId === actor.userId;
    if (!takes && !releases) throw new AppError("Seul le propriétaire peut confier ce client à quelqu'un d'autre.", 403, "FORBIDDEN");
  }

  const member = assigneeId
    ? await prisma.user.findFirst({ where: { id: assigneeId, organizationId, active: true }, select: { id: true, name: true, whatsappNumber: true } })
    : null;
  if (assigneeId && !member) throw new ValidationError("Ce membre de l'équipe est introuvable ou son compte est désactivé.");

  const { contact, ...current } = conversation;
  if (current.assignedUserId === (member?.id ?? null)) return current;

  const updated = await prisma.conversation.update({
    where: { id: conversationId },
    data: { assignedUserId: member?.id ?? null, assignedAt: member ? now : null },
    select: assignmentSelect,
  });

  // Le membre est prévenu qu'on lui confie ce client (pas quand il le prend lui-même).
  if (member && member.id !== actor.userId) {
    const actorName = (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name?.trim() || "Le propriétaire";
    const phone = contact.whatsappJid.endsWith("@s.whatsapp.net") ? contact.whatsappJid.split("@")[0] : null;
    const who = customerLabel(contact.displayName, phone);
    void alertTeamMember(organizationId, member, {
      category: "conversations",
      title: `📌 Client confié : ${who}`,
      body: `${actorName} vous a confié ce client : vous recevrez désormais ses alertes (commandes, paiements, demandes). Répondez-lui depuis la conversation.`,
      url: conversationUrl(conversationId),
      tag: `assign-${conversationId}`,
    });
  }
  return updated;
}

/** Nombre de clients confiés à chaque membre (page Équipe). */
export async function countAssignedConversations(organizationId: string): Promise<Map<string, number>> {
  const rows = await prisma.conversation.groupBy({
    by: ["assignedUserId"],
    where: { organizationId, assignedUserId: { not: null } },
    _count: { _all: true },
  });
  return new Map(rows.flatMap((row) => (row.assignedUserId ? [[row.assignedUserId, row._count._all] as const] : [])));
}
