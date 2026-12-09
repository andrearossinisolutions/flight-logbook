import { prisma } from "@/lib/prisma";

/** Ultimo volo non bozza della matricola (per proporre l'orametro di partenza). */
export async function getLastHobbs(registration: string) {
  return prisma.flight.findFirst({
    where: { aircraftRegistration: registration.toUpperCase(), movement: { isDraft: false } },
    orderBy: { movement: { date: "desc" } },
    select: { id: true, inputMode: true, hobbsEndMinutes: true },
  });
}

/** Minuti da proporre come orametro di partenza: solo se l'ultimo volo era in modalità orametro. */
export async function suggestedHobbsStart(registration: string): Promise<number | null> {
  const last = await getLastHobbs(registration);
  if (!last || last.inputMode !== "HOBBS" || last.hobbsEndMinutes === null) return null;
  return last.hobbsEndMinutes;
}
