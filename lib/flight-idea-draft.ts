// Togliere la data a una bozza: condizioni e prenotazione collegata.
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

type DraftMovement = Prisma.MovementGetPayload<{
  include: { flight: { include: { gpxFiles: { select: { id: true } }; acarsSession: true } } };
}>;

type MovementLike = {
  userId: string;
  type: string;
  isDraft: boolean;
  flight: {
    isWorkshop: boolean;
    engineOn: Date | null;
    engineOff: Date | null;
    takeoffAt: Date | null;
    landingAt: Date | null;
    gpxFiles: unknown[];
    acarsSession: NonNullable<DraftMovement["flight"]>["acarsSession"];
  } | null;
};

// Campi della sessione ACARS che contengono dati registrati (esclusi contatto e uscita).
const ACARS_DATA_FIELDS = [
  "nextReportAt", "startedAt", "engineOn", "takeoffAt", "landingAt", "engineOff",
  "hobbsStartMinutes", "hobbsEndMinutes", "fuelStartLiters", "fuelEndLiters",
  "fuelHangarStartLiters", "fuelHangarEndLiters", "enRouteLiters", "enRoutePricePaid", "legsJson",
] as const;

/** Motivo per cui non si può togliere la data alla bozza; null se si può. */
export function ideaBlockReason(userId: string, movement: MovementLike): string | null {
  const flight = movement.flight;
  if (movement.userId !== userId || movement.type !== "FLIGHT" || !movement.isDraft || !flight) {
    return "Si può togliere la data solo a una tua pianificazione.";
  }
  if (flight.isWorkshop) return "Un volo officina non può andare in Prossimamente.";
  if (flight.engineOn || flight.engineOff || flight.takeoffAt || flight.landingAt) {
    return "Non si può togliere la data: il volo ha già orari registrati.";
  }
  if (flight.gpxFiles.length > 0) return "Non si può togliere la data: il volo ha tracce GPX.";
  const acars = flight.acarsSession;
  if (acars && ACARS_DATA_FIELDS.some((field) => acars[field] !== null)) {
    return "Non si può togliere la data: l'ACARS ha già registrato dati per questo volo.";
  }
  return null;
}

/** Prenotazione dell'utente collegata alla bozza (esplicita, oppure stesso aereo e orari sovrapposti). */
export async function findOwnDraftBooking(
  userId: string,
  movement: {
    date: Date;
    flight: { bookingId: string | null; partnershipAircraftId: string | null; durationMinutes: number };
  }
) {
  const { flight } = movement;
  if (flight.bookingId) {
    return prisma.partnershipBooking.findFirst({ where: { id: flight.bookingId, userId } });
  }
  if (!flight.partnershipAircraftId) return null;
  return prisma.partnershipBooking.findFirst({
    where: {
      userId,
      aircraftId: flight.partnershipAircraftId,
      flight: null,
      startTime: { lt: new Date(movement.date.getTime() + flight.durationMinutes * 60 * 1000) },
      endTime: { gt: movement.date },
    },
    orderBy: { startTime: "asc" },
  });
}
