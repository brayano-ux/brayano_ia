import { prisma } from "../database/client.js";

export interface ConversationAssignee {
  id: string;
  name: string;
  email: string;
  role: "ADMIN" | "AGENT";
  whatsappNumber: string | null;
}

/**
 * Membre de l'équipe à qui ce client est confié (compte actif de la même entreprise), ou null.
 * Ses alertes lui sont envoyées à la place du propriétaire (voir owner-control/owner-alerts.ts).
 */
export async function conversationAssignee(organizationId: string, conversationId: string | null | undefined): Promise<ConversationAssignee | null> {
  if (!conversationId) return null;
  const row = await prisma.conversation.findFirst({
    where: { id: conversationId, organizationId },
    select: { assignedUser: { select: { id: true, name: true, email: true, role: true, whatsappNumber: true, active: true, organizationId: true } } },
  });
  const user = row?.assignedUser;
  if (!user || !user.active || user.organizationId !== organizationId) return null;
  return { id: user.id, name: user.name, email: user.email, role: user.role, whatsappNumber: user.whatsappNumber };
}
