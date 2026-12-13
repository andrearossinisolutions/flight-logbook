import { prisma } from "@/lib/prisma";

/**
 * Chi può modificare/vedere un volo: il proprietario del movimento oppure un ADMIN
 * della partnership dell'aereo usato.
 */
export async function canAccessFlightMovement(
  userId: string,
  movement: { userId: string; flight?: { partnershipAircraftId: string | null } | null }
): Promise<boolean> {
  if (movement.userId === userId) return true;
  const aircraftId = movement.flight?.partnershipAircraftId;
  if (!aircraftId) return false;
  const aircraft = await prisma.partnershipAircraft.findUnique({
    where: { id: aircraftId },
    include: { partnership: { include: { members: true } } },
  });
  if (!aircraft) return false;
  const member = aircraft.partnership.members.find((mem) => mem.userId === userId);
  return !!member && member.role === "ADMIN";
}
