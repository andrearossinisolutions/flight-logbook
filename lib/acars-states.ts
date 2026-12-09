// Logica pura degli stati del volo ACARS (nessuna dipendenza da React o dal db).
import { aircraftLimit, hasInconsistentFuel, tanksLimit } from "@/lib/fuel";
import { formatDateTimeInput, parseRomeDateTime } from "@/lib/utils";

export type TimeKind = "engineOn" | "takeoffAt" | "landingAt" | "engineOff";

/** Dati della sessione, serializzabili (ISO per gli istanti). */
export type AcarsData = {
  startedAt: string | null;
  engineOn: string | null;
  takeoffAt: string | null;
  landingAt: string | null;
  engineOff: string | null;
  hobbsStartMinutes: number | null;
  hobbsEndMinutes: number | null;
  fuelStartLiters: number | null;
  fuelEndLiters: number | null;
  fuelHangarStartLiters: number | null;
  fuelHangarEndLiters: number | null;
  enRouteLiters: number | null;
  enRoutePricePaid: number | null;
};

export const EMPTY_ACARS_DATA: AcarsData = {
  startedAt: null,
  engineOn: null,
  takeoffAt: null,
  landingAt: null,
  engineOff: null,
  hobbsStartMinutes: null,
  hobbsEndMinutes: null,
  fuelStartLiters: null,
  fuelEndLiters: null,
  fuelHangarStartLiters: null,
  fuelHangarEndLiters: null,
  enRouteLiters: null,
  enRoutePricePaid: null,
};

export type AcarsPhase = "PRE" | "IN_VOLO" | "ARRIVATO";

/** Fase derivata dai dati: prima dell'avvio, in volo, dopo l'atterraggio. */
export function phaseOf(data: Pick<AcarsData, "startedAt" | "landingAt">): AcarsPhase {
  if (!data.startedAt) return "PRE";
  if (!data.landingAt) return "IN_VOLO";
  return "ARRIVATO";
}

const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;

/**
 * Orario digitato "HH:MM" -> istante. Giorno = giorno (Roma) della data pianificata del volo;
 * se risulta prima dell'istante precedente della catena si somma un giorno (volo a cavallo della mezzanotte).
 * Rifiuta orari oltre now + 10 minuti.
 */
export function resolveTypedTime(
  hhmm: string,
  flightDate: Date,
  previous: Date | null,
  now: Date
): { ok: true; at: Date } | { ok: false; error: string } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return { ok: false, error: "Orario non valido (HH:MM)." };
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return { ok: false, error: "Orario non valido (HH:MM)." };
  const day = formatDateTimeInput(flightDate).slice(0, 10);
  let at = parseRomeDateTime(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`);
  if (!at) return { ok: false, error: "Orario non valido." };
  if (previous && at.getTime() < previous.getTime()) {
    at = new Date(at.getTime() + 24 * 60 * 60 * 1000);
    if (at.getTime() - previous.getTime() > 24 * 60 * 60 * 1000) {
      return { ok: false, error: "Voli oltre le 24 ore non supportati." };
    }
  }
  if (at.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
    return { ok: false, error: "L'orario non può essere nel futuro." };
  }
  return { ok: true, at };
}

/** Orametro: ore intere >= 0 (nessun tetto) e minuti 0-59 -> minuti totali. Null se non valido. */
export function hobbsToMinutes(hours: number, minutes: number): number | null {
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function splitHobbs(totalMinutes: number | null): { hours: number; minutes: number } | null {
  if (totalMinutes === null) return null;
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 };
}

/** Vincoli sulla catena degli orari: bloccanti (come il parse del form) e avvisi. */
export function checkTimes(
  data: Pick<AcarsData, TimeKind>
): { errors: string[]; warnings: string[] } {
  const t = (v: string | null) => (v ? new Date(v).getTime() : null);
  const on = t(data.engineOn);
  const to = t(data.takeoffAt);
  const ld = t(data.landingAt);
  const off = t(data.engineOff);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (on !== null && off !== null && off < on) errors.push("Motore spento prima del motore acceso.");
  if (to !== null && ld !== null && ld < to) errors.push("Atterraggio prima del decollo.");
  if (on !== null && to !== null && to < on) warnings.push("Decollo prima del motore acceso.");
  if (ld !== null && off !== null && off < ld) warnings.push("Motore spento prima dell'atterraggio.");
  return { errors, warnings };
}

export type ConfirmContext = {
  isCompanyAircraft: boolean;
  tankCapacityLiters: number | null;
  hangarCapacityLiters: number | null;
  instructorMinutes: number;
};

/** Vero se il volo si può confermare (uscire dalla bozza); `reasons` spiega cosa manca. */
export function canConfirm(data: AcarsData, ctx: ConfirmContext): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (data.fuelStartLiters === null) reasons.push("Manca il carburante a bordo alla partenza.");
  if (data.fuelEndLiters === null) reasons.push("Manca il carburante a bordo all'arrivo.");
  if (data.hobbsStartMinutes === null) reasons.push("Manca l'orametro di partenza.");
  if (data.hobbsEndMinutes === null) reasons.push("Manca l'orametro di arrivo.");
  if (data.hobbsStartMinutes !== null && data.hobbsEndMinutes !== null) {
    const duration = data.hobbsEndMinutes - data.hobbsStartMinutes;
    if (duration <= 0) reasons.push("L'orametro di arrivo deve essere maggiore di quello di partenza.");
    else if (ctx.instructorMinutes > duration) reasons.push("I minuti istruttore superano la durata del volo.");
  }
  reasons.push(...checkTimes(data).errors);
  if (ctx.isCompanyAircraft && ctx.tankCapacityLiters !== null) {
    const limit = aircraftLimit(ctx.tankCapacityLiters);
    for (const [v, label] of [
      [data.fuelStartLiters, "Carburante alla partenza"],
      [data.enRouteLiters, "Rifornimento"],
      [data.fuelEndLiters, "Carburante all'arrivo"],
    ] as Array<[number | null, string]>) {
      if (v !== null && v > limit) reasons.push(`${label}: il valore massimo è ${limit}.`);
    }
  }
  if (ctx.isCompanyAircraft && ctx.hangarCapacityLiters !== null) {
    const hl = tanksLimit(ctx.hangarCapacityLiters);
    if (data.fuelHangarEndLiters !== null && data.fuelHangarEndLiters > hl) {
      reasons.push(`Carburante in hangar: il valore massimo è ${hl}.`);
    }
  }
  if (
    hasInconsistentFuel({
      fuelStartLiters: data.fuelStartLiters,
      fuelEnRouteLiters: data.enRouteLiters,
      fuelEndLiters: data.fuelEndLiters,
    })
  ) {
    reasons.push("Carburante incoerente: all'arrivo risulta più carburante di quello disponibile.");
  }
  return { ok: reasons.length === 0, reasons };
}

/** Orario del rifornimento da taniche attorno alla data del volo (la data del volo non cambia). */
export function refuelInstant(
  when: "before" | "after",
  flightDate: Date,
  now: Date
): Date {
  if (when === "before") return new Date(Math.min(now.getTime(), flightDate.getTime()));
  return new Date(Math.max(now.getTime(), flightDate.getTime() + 60 * 1000));
}
