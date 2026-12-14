import { prisma } from "@/lib/prisma";

const HOUR = 60 * 60 * 1000;
const AHEAD_MS = 3 * HOUR;
const NOT_STARTED_LATE_MS = 1 * HOUR;
const IN_PROGRESS_MAX_MS = 12 * HOUR;
const PARKING_MAX_MS = 2 * HOUR;

/**
 * Volo da aprire in automatico nell'ACARS (solo proprietario).
 * - in corso (avviato): fino a 12 ore dall'avvio, anche se era stato premuto «Esci», finché il motore non è spento; con il
 *   motore spento (Parking, magari una tappa) solo entro 2 ore dallo spegnimento e rispettando «Esci»;
 * - mai avviato: da 3 ore prima a 1 ora dopo l'orario pianificato, salvo «Esci» già premuto.
 * Più voli: il più vicino a ora, a parità quello già avviato.
 */
export async function findAcarsAutoOpenCandidate(user: { id: string }, now = new Date()): Promise<string | null> {
  const nowMs = now.getTime();
  const movements = await prisma.movement.findMany({
    where: {
      userId: user.id,
      type: "FLIGHT",
      isDraft: true,
      flight: { isNot: null },
      OR: [
        { date: { gte: new Date(nowMs - IN_PROGRESS_MAX_MS), lte: new Date(nowMs + AHEAD_MS) } },
        {
          flight: {
            is: {
              acarsSession: {
                is: {
                  startedAt: { gte: new Date(nowMs - IN_PROGRESS_MAX_MS) },
                  OR: [{ engineOff: null }, { engineOff: { gte: new Date(nowMs - PARKING_MAX_MS) } }],
                },
              },
            },
          },
        },
      ],
    },
    select: { id: true, date: true, flight: { select: { acarsSession: true } } },
  });

  let best: { id: string; distance: number; started: boolean } | null = null;
  for (const m of movements) {
    const s = m.flight?.acarsSession;
    const dateMs = m.date.getTime();
    const started = !!s?.startedAt;
    let ok: boolean;
    if (started) {
      const inProgress = !s?.engineOff || (nowMs - s.engineOff.getTime() <= PARKING_MAX_MS && !s.dismissedAt);
      ok = inProgress && nowMs - s!.startedAt!.getTime() <= IN_PROGRESS_MAX_MS;
    } else {
      ok = !s?.dismissedAt && dateMs >= nowMs - NOT_STARTED_LATE_MS && dateMs <= nowMs + AHEAD_MS;
    }
    if (!ok) continue;
    const distance = Math.abs(dateMs - nowMs);
    if (!best || distance < best.distance || (distance === best.distance && started && !best.started)) {
      best = { id: m.id, distance, started };
    }
  }
  return best?.id ?? null;
}
