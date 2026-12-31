// Logica pura degli stati del volo ACARS (nessuna dipendenza da React o dal db).
import type { AcarsSession } from "@prisma/client";
import { aircraftLimit, hasInconsistentFuel, tanksLimit } from "@/lib/fuel";
import { formatDateTimeInput, parseRomeDateTime } from "@/lib/utils";

export type TimeKind = "engineOn" | "takeoffAt" | "landingAt" | "engineOff";

/** Numero massimo di tratte per volo (chiuse + corrente). */
export const MAX_LEGS = 50;

/**
 * Tratta già chiusa: orari e carburante a bordo all'inizio e all'atterraggio. Si chiude con un nuovo Engine Start dopo il
 * Parking oppure con «Take-off again» da Landed: in questo caso `engineOff` resta null (motore rimasto acceso) e la tratta
 * dopo non ha né `engineOn` né carburante di partenza.
 */
export type Leg = {
  engineOn: string | null;
  takeoffAt: string | null;
  landingAt: string | null;
  engineOff: string | null;
  fuelStartLiters: number | null;
  fuelEndLiters: number | null;
  /** Litri rifornti alla tappa dopo questa tratta: da taniche di società e da fonte esterna a pagamento (distinti). */
  refuelTanksLiters: number;
  /** Rifornimento esterno alla tappa registrato PRIMA dell'arrivo digitato: entra nel consumo. */
  refuelOwnLiters: number;
  /** Rifornimento esterno alla tappa registrato DOPO l'arrivo digitato: solo spesa del socio, non consumo. */
  refuelAfterArrivalLiters: number;
  /** Orametro di arrivo digitato a questa tappa (serve solo a ripristinarlo con Back); assente nelle tratte salvate prima. */
  hobbsEndMinutes?: number | null;
};

/**
 * Dati della sessione, serializzabili (ISO per gli istanti). I campi piatti (orari, carburante di partenza/arrivo)
 * descrivono la tratta CORRENTE; `legs` contiene le tratte già chiuse. Orametro, hangar e rifornimenti (`enRoute*`,
 * cumulativi su tutto il volo) restano riferiti al volo intero.
 */
export type AcarsData = {
  legs: Leg[];
  /** Rifornimenti fatti in Parking sulla tratta corrente (finiscono nella tratta quando si ripartisce). */
  stopTanksLiters: number;
  stopOwnLiters: number;
  stopAfterLiters: number;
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
  legs: [],
  stopTanksLiters: 0,
  stopOwnLiters: 0,
  stopAfterLiters: 0,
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

/** Stato (label) della tratta corrente: dall'ultimo orario presente. */
export type AcarsState = "Preflight" | "Departure" | "Enroute" | "Landed" | "Parking";

export function stateOf(data: Pick<AcarsData, TimeKind>): AcarsState {
  if (data.engineOff) return "Parking";
  if (data.landingAt) return "Landed";
  if (data.takeoffAt) return "Enroute";
  if (data.engineOn) return "Departure";
  return "Preflight";
}

const LEG_KEYS = ["engineOn", "takeoffAt", "landingAt", "engineOff"] as const;
const strOrNull = (v: unknown) => (typeof v === "string" && !Number.isNaN(new Date(v).getTime()) ? v : null);
const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

const nonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** `legsJson` = { legs, stopTanks, stopOwn }; JSON assente o corrotto = nessuna tratta. */
export function parseLegsJson(json: string | null | undefined): { legs: Leg[]; stopTanksLiters: number; stopOwnLiters: number; stopAfterLiters: number } {
  const empty = { legs: [] as Leg[], stopTanksLiters: 0, stopOwnLiters: 0, stopAfterLiters: 0 };
  if (!json) return empty;
  try {
    const parsed = JSON.parse(json);
    const rawLegs = Array.isArray(parsed) ? parsed : parsed?.legs;
    if (!Array.isArray(rawLegs)) return empty;
    const legs = rawLegs.slice(0, MAX_LEGS).flatMap((l): Leg[] => {
      if (!l || typeof l !== "object") return [];
      const o = l as Record<string, unknown>;
      return [{
        engineOn: strOrNull(o.engineOn),
        takeoffAt: strOrNull(o.takeoffAt),
        landingAt: strOrNull(o.landingAt),
        engineOff: strOrNull(o.engineOff),
        fuelStartLiters: numOrNull(o.fuelStartLiters),
        fuelEndLiters: numOrNull(o.fuelEndLiters),
        refuelTanksLiters: nonNeg(o.refuelTanksLiters),
        refuelOwnLiters: nonNeg(o.refuelOwnLiters),
        refuelAfterArrivalLiters: nonNeg(o.refuelAfterArrivalLiters),
        ...("hobbsEndMinutes" in o ? { hobbsEndMinutes: numOrNull(o.hobbsEndMinutes) } : {}),
      }];
    });
    return { legs, stopTanksLiters: nonNeg(parsed?.stopTanks), stopOwnLiters: nonNeg(parsed?.stopOwn), stopAfterLiters: nonNeg(parsed?.stopAfter) };
  } catch {
    return empty;
  }
}

/** Valore da scrivere in `legsJson` (null se non c'è nulla da ricordare). */
export function serializeLegs(data: Pick<AcarsData, "legs" | "stopTanksLiters" | "stopOwnLiters" | "stopAfterLiters">): string | null {
  if (data.legs.length === 0 && data.stopTanksLiters === 0 && data.stopOwnLiters === 0 && data.stopAfterLiters === 0) return null;
  return JSON.stringify({ legs: data.legs, stopTanks: data.stopTanksLiters, stopOwn: data.stopOwnLiters, stopAfter: data.stopAfterLiters });
}

/** Dati della sessione salvata -> AcarsData (usata dalla pagina e dalle azioni). */
export function acarsDataFromSession(session: AcarsSession | null | undefined): AcarsData {
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const l = parseLegsJson(session?.legsJson);
  return {
    legs: l.legs,
    stopTanksLiters: l.stopTanksLiters,
    stopOwnLiters: l.stopOwnLiters,
    stopAfterLiters: l.stopAfterLiters,
    startedAt: iso(session?.startedAt),
    engineOn: iso(session?.engineOn),
    takeoffAt: iso(session?.takeoffAt),
    landingAt: iso(session?.landingAt),
    engineOff: iso(session?.engineOff),
    hobbsStartMinutes: session?.hobbsStartMinutes ?? null,
    hobbsEndMinutes: session?.hobbsEndMinutes ?? null,
    fuelStartLiters: session?.fuelStartLiters ?? null,
    fuelEndLiters: session?.fuelEndLiters ?? null,
    fuelHangarStartLiters: session?.fuelHangarStartLiters ?? null,
    fuelHangarEndLiters: session?.fuelHangarEndLiters ?? null,
    enRouteLiters: session?.enRouteLiters ?? null,
    enRoutePricePaid: session?.enRoutePricePaid ?? null,
  };
}

/** La tratta corrente (campi piatti) come Leg. */
export function currentLeg(data: AcarsData): Leg {
  return {
    engineOn: data.engineOn,
    takeoffAt: data.takeoffAt,
    landingAt: data.landingAt,
    engineOff: data.engineOff,
    fuelStartLiters: data.fuelStartLiters,
    fuelEndLiters: data.fuelEndLiters,
    refuelTanksLiters: data.stopTanksLiters,
    refuelOwnLiters: data.stopOwnLiters,
    refuelAfterArrivalLiters: data.stopAfterLiters,
    hobbsEndMinutes: data.hobbsEndMinutes,
  };
}

/** Tutte le tratte, chiuse e corrente (per riepilogo e conferma). */
export const allLegs = (data: AcarsData): Leg[] => [...data.legs, currentLeg(data)];

/** Vero se la tratta corrente è partita con «Take-off again», cioè senza spegnere il motore dopo l'atterraggio precedente. */
export function isEngineRunningLeg(data: Pick<AcarsData, "legs">): boolean {
  const prev = data.legs[data.legs.length - 1];
  return !!prev && prev.engineOff === null;
}

/** Messaggio se il volo ha già il massimo delle tratte, altrimenti null. */
export function legLimitError(data: Pick<AcarsData, "legs">): string | null {
  return data.legs.length + 1 >= MAX_LEGS ? `Massimo ${MAX_LEGS} tratte per volo: chiudi questo volo e aprine un altro.` : null;
}

const TIME_ORDER: TimeKind[] = ["engineOn", "takeoffAt", "landingAt", "engineOff"];

/** Istante che precede `kind` nella catena: ultimo orario della tratta corrente, altrimenti la fine della tratta precedente. */
export function previousInstant(data: AcarsData, kind: TimeKind): string | null {
  const inLeg = TIME_ORDER.slice(0, TIME_ORDER.indexOf(kind)).map((k) => data[k]).filter(Boolean).pop();
  const prev = data.legs[data.legs.length - 1];
  return inLeg ?? prev?.engineOff ?? prev?.landingAt ?? null;
}

/** Chiude la tratta corrente e ne apre una vuota. L'orametro di arrivo passa alla tratta chiusa: quello del volo va riletto alla fine. */
function openLeg(data: AcarsData): AcarsData {
  return {
    ...data,
    legs: [...data.legs, currentLeg(data)],
    engineOn: null,
    takeoffAt: null,
    landingAt: null,
    engineOff: null,
    hobbsEndMinutes: null,
    fuelStartLiters: null,
    fuelEndLiters: null,
    stopTanksLiters: 0,
    stopOwnLiters: 0,
    stopAfterLiters: 0,
  };
}

/** Nuovo Engine Start dopo il Parking: chiude la tratta corrente e ne apre una (solo orario di accensione e carburante di partenza). */
export function startNextLeg(data: AcarsData, at: string, fuelStartLiters: number | null): AcarsData {
  return { ...openLeg(data), engineOn: at, fuelStartLiters };
}

/** «Take-off again» da Landed, a motore acceso: chiude la tratta corrente senza `engineOff` e ne apre una con il solo decollo. */
export function takeoffAgain(data: AcarsData, at: string): AcarsData {
  return { ...openLeg(data), takeoffAt: at };
}

/** Annulla l'ultima ripartenza: la tratta precedente torna corrente (a Parking, o a Landed se il motore era rimasto acceso). */
export function undoNextLeg(data: AcarsData): AcarsData {
  const prev = data.legs[data.legs.length - 1];
  if (!prev) return data;
  const { refuelTanksLiters, refuelOwnLiters, refuelAfterArrivalLiters, hobbsEndMinutes = data.hobbsEndMinutes, ...times } = prev;
  return { ...data, ...times, hobbsEndMinutes, legs: data.legs.slice(0, -1), stopTanksLiters: refuelTanksLiters, stopOwnLiters: refuelOwnLiters, stopAfterLiters: refuelAfterArrivalLiters };
}

/** Errori di coerenza tra tratte consecutive e dentro le tratte chiuse (prefisso «Tratta N»). */
export function checkLegChain(data: AcarsData): string[] {
  const errors: string[] = [];
  const legs = allLegs(data);
  legs.forEach((leg, i) => {
    if (i < data.legs.length) {
      for (const e of checkTimes(leg).errors) errors.push(`Tratta ${i + 1}: ${e}`);
    }
    const prev = legs[i - 1];
    if (prev?.engineOff && leg.engineOn && new Date(leg.engineOn).getTime() < new Date(prev.engineOff).getTime()) {
      errors.push(`Tratta ${i + 1}: motore acceso prima dello spegnimento della tratta precedente.`);
    }
    if (prev && !prev.engineOff && prev.landingAt) {
      // Motore rimasto acceso: la tratta riparte dall'atterraggio precedente.
      const landed = new Date(prev.landingAt).getTime();
      if (leg.takeoffAt && new Date(leg.takeoffAt).getTime() < landed) errors.push(`Tratta ${i + 1}: decollo prima dell'atterraggio precedente.`);
      if (leg.engineOff && new Date(leg.engineOff).getTime() < landed) errors.push(`Tratta ${i + 1}: motore spento prima dell'atterraggio precedente.`);
    }
  });
  return errors;
}

/**
 * Litri da scrivere in `fuelEnRouteLiters` del Flight (lato consumo): rifornimenti esterni contati (`enRouteLiters`: registrati
 * prima dell'arrivo digitato, o in Preflight) + litri da taniche e litri registrati dopo l'arrivo alle tappe delle tratte chiuse
 * (il carburante a bordo sale tra la lettura di arrivo e la partenza successiva). Così il consumo
 * (partenza + rifornimenti - arrivo) è la somma per tratta. I rifornimenti dopo l'arrivo dell'ULTIMA tratta non entrano.
 * Non è spesa del socio e non tocca l'hangar digitato (già scalato dal PartnershipFuelLog).
 */
export function flightEnRouteLiters(data: AcarsData): number | null {
  const stops = data.legs.reduce((s, l) => s + l.refuelTanksLiters + l.refuelAfterArrivalLiters, 0);
  if (data.enRouteLiters === null && stops === 0) return null;
  return (data.enRouteLiters ?? 0) + stops;
}

/** Litri esterni (a pagamento) del volo, per la spesa del socio: contati nel consumo + registrati dopo l'arrivo. */
export function ownRefuelLiters(data: AcarsData): number {
  return (data.enRouteLiters ?? 0) + data.stopAfterLiters + data.legs.reduce((s, l) => s + l.refuelAfterArrivalLiters, 0);
}

/** Dati del volo intero da scrivere nel Flight: primo accensione/decollo, ultimo atterraggio/spegnimento. */
export function flightTimes(data: AcarsData) {
  const legs = allLegs(data);
  const first = legs[0];
  const last = legs[legs.length - 1];
  return { engineOn: first.engineOn, takeoffAt: first.takeoffAt, landingAt: last.landingAt, engineOff: last.engineOff };
}

const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;

/**
 * Orario digitato "HH:MM" -> istante. Giorno = giorno (Roma) della data pianificata del volo;
 * se risulta prima dell'istante precedente della catena si somma un giorno (volo a cavallo della mezzanotte),
 * salvo che cada nello stesso minuto: allora coincide con l'istante precedente.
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
  // Stesso minuto dell'istante precedente (che ha anche i secondi): vale l'istante precedente, non il giorno dopo.
  const sameMinute = (d: Date) => !!previous && d.getTime() < previous.getTime() && previous.getTime() - d.getTime() < 60 * 1000;
  if (previous && at.getTime() < previous.getTime() && !sameMinute(at)) {
    at = new Date(at.getTime() + 24 * 60 * 60 * 1000);
    if (at.getTime() - previous.getTime() > 24 * 60 * 60 * 1000) {
      return { ok: false, error: "Voli oltre le 24 ore non supportati." };
    }
  }
  if (previous && sameMinute(at)) at = new Date(previous.getTime());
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

/** Ciclo motore: tratte consecutive senza spegnimento (di norma una sola), con il carburante tra accensione e spegnimento. */
type EngineCycle = { label: string; legs: number; fuelStartLiters: number | null; fuelEndLiters: number | null; refuelLiters: number };

function engineCycles(data: AcarsData): EngineCycle[] {
  const cycles: EngineCycle[] = [];
  let first = 1;
  allLegs(data).forEach((l, i, legs) => {
    const c = cycles[cycles.length - 1];
    if (c && legs[i - 1].engineOff === null) {
      // Ripartito a motore acceso: valgono la partenza della prima tratta e l'arrivo dell'ultima. Un rifornimento rimasto sulla
      // tratta precedente (Engine Off annullato con Back) è carburante in più a metà ciclo, comunque sia stato registrato.
      c.refuelLiters += legs[i - 1].refuelTanksLiters + legs[i - 1].refuelAfterArrivalLiters + l.refuelOwnLiters;
      c.fuelEndLiters = l.fuelEndLiters;
      c.legs++;
      c.label = `Tratte ${first}-${i + 1}`;
    } else {
      first = i + 1;
      cycles.push({ label: `Tratta ${i + 1}`, legs: 1, fuelStartLiters: l.fuelStartLiters, fuelEndLiters: l.fuelEndLiters, refuelLiters: l.refuelOwnLiters });
    }
  });
  // `enRouteLiters` = rifornimenti esterni in Preflight + quelli alle tappe prima dell'arrivo (già contati sopra): il resto è
  // il Preflight, fatto dopo aver letto il carburante di partenza, e vale per il primo ciclo.
  const atStops = allLegs(data).reduce((s, l) => s + l.refuelOwnLiters, 0);
  cycles[0].refuelLiters += Math.max(0, (data.enRouteLiters ?? 0) - atStops);
  return cycles;
}

/**
 * Vero se il volo si può confermare (uscire dalla bozza); `reasons` spiega cosa manca.
 * Carburante: partenza = prima tratta, arrivo = tratta corrente (ultima). Il consumo si controlla per ciclo motore
 * (arrivo non superiore alla partenza): senza «Take-off again» ogni ciclo è una tratta. Con un solo ciclo resta la formula
 * di sempre con i rifornimenti.
 */
export function canConfirm(data: AcarsData, ctx: ConfirmContext): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const multi = data.legs.length > 0;
  const startFuel = multi ? data.legs[0].fuelStartLiters : data.fuelStartLiters;
  if (startFuel === null) reasons.push("Manca il carburante a bordo alla partenza.");
  if (data.fuelEndLiters === null) reasons.push("Manca il carburante a bordo all'arrivo.");
  const cycles = engineCycles(data);
  const closedCycles = cycles.slice(0, -1);
  const lastCycle = cycles[cycles.length - 1];
  for (const c of closedCycles) {
    if (c.fuelStartLiters === null || c.fuelEndLiters === null) reasons.push(`${c.label}: manca il carburante a bordo (partenza o arrivo).`);
  }
  if (closedCycles.length > 0 && lastCycle.legs > 1 && lastCycle.fuelStartLiters === null) {
    reasons.push(`${lastCycle.label}: manca il carburante a bordo alla partenza.`);
  }
  if (data.hobbsStartMinutes === null) reasons.push("Manca l'orametro di partenza.");
  if (data.hobbsEndMinutes === null) reasons.push("Manca l'orametro di arrivo.");
  if (data.hobbsStartMinutes !== null && data.hobbsEndMinutes !== null) {
    const duration = data.hobbsEndMinutes - data.hobbsStartMinutes;
    if (duration <= 0) reasons.push("L'orametro di arrivo deve essere maggiore di quello di partenza.");
    else if (ctx.instructorMinutes > duration) reasons.push("I minuti istruttore superano la durata del volo.");
  }
  reasons.push(...checkTimes(data).errors);
  reasons.push(...checkLegChain(data));
  if (ctx.isCompanyAircraft && ctx.tankCapacityLiters !== null) {
    const limit = aircraftLimit(ctx.tankCapacityLiters);
    const checks: Array<[number | null, string]> = [[data.fuelStartLiters, "Carburante alla partenza"], [data.fuelEndLiters, "Carburante all'arrivo"]];
    // I rifornimenti sono cumulativi: con più tratte il limite vale per il singolo rifornimento (controllato quando si registra).
    if (!multi) checks.push([data.enRouteLiters, "Rifornimento"]);
    for (const l of data.legs) checks.push([l.fuelStartLiters, "Carburante alla partenza"], [l.fuelEndLiters, "Carburante all'arrivo"]);
    for (const [v, label] of checks) {
      if (v !== null && v > limit) reasons.push(`${label}: il valore massimo è ${limit}.`);
    }
  }
  if (ctx.isCompanyAircraft && ctx.hangarCapacityLiters !== null) {
    const hl = tanksLimit(ctx.hangarCapacityLiters);
    if (data.fuelHangarEndLiters !== null && data.fuelHangarEndLiters > hl) {
      reasons.push(`Carburante in hangar: il valore massimo è ${hl}.`);
    }
  }
  // Per ciclo motore: consumo = partenza + rifornimenti registrati prima dell'arrivo - arrivo (quelli dopo l'arrivo non contano).
  for (const c of closedCycles) {
    if (hasInconsistentFuel({ fuelStartLiters: c.fuelStartLiters, fuelEnRouteLiters: c.refuelLiters, fuelEndLiters: c.fuelEndLiters })) {
      reasons.push(`${c.label}: carburante incoerente, all'arrivo risulta più carburante che alla partenza.`);
    }
  }
  if (
    hasInconsistentFuel({
      fuelStartLiters: lastCycle.fuelStartLiters,
      // Un solo ciclo: il totale del volo, che comprende già il Preflight. Più cicli: solo i rifornimenti dell'ultimo.
      fuelEnRouteLiters: closedCycles.length > 0 ? lastCycle.refuelLiters : flightEnRouteLiters(data),
      fuelEndLiters: lastCycle.fuelEndLiters,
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
