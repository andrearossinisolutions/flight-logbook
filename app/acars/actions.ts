"use server";

import { revalidatePath } from "next/cache";
import type { AcarsSession } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSessionFromCookie } from "@/lib/auth";
import {
  acarsDataFromSession,
  canConfirm,
  checkLegChain,
  checkTimes,
  flightEnRouteLiters,
  ownRefuelLiters,
  flightTimes,
  isEngineRunningLeg,
  legLimitError,
  previousInstant,
  serializeLegs,
  stateOf,
  startNextLeg,
  takeoffAgain as takeoffAgainLeg,
  undoNextLeg,
  hobbsToMinutes,
  refuelInstant,
  resolveTypedTime,
  type AcarsData,
  type TimeKind,
} from "@/lib/acars-states";
import { MAX_TECHNICAL_LITERS, aircraftLimit, realBurnLiters, resolveFuelPriceSnapshot, tanksLimit, fuelExpenseDescription } from "@/lib/fuel";
import { computeCompanyCosts, isFuelExpenseEligible, validateFuelLimits } from "@/lib/flight-costs";
import { saveGpxFiles } from "@/lib/flight-gpx";
import { resolveCoords } from "@/lib/place-coords";
import { ITALIAN_AIRPORTS, reverseGeocode } from "@/lib/weather";
import { nameForCoord, formatCoordLabel, type PlaceCandidate } from "@/lib/gpx-place-label";
import { canAccessFlightMovement } from "@/lib/flight-access";
import { createRefuelFromFormData } from "@/lib/refuel";
import { getOnboardStatus, getHangarStatus } from "@/lib/fuel-onboard";
import { MAX_QUEUE_EVENTS, ValidationError, lastRecordedRestart, parseQueuedEvents, type AcarsErrorCode, type QueuedEvent } from "@/lib/acars-queue";

type SetResult =
  | { ok: true; nextReportAt: string; serverNow: string }
  | { ok: false; error: string };

const TOLERANCE_MS = 10_000;
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

// Niente redirect: se la sessione è scaduta si restituisce un errore e il client mostra il messaggio.
async function getOwnedPlannedFlight(movementId: string) {
  const session = await getSessionFromCookie();
  if (!session) return { error: "Sessione scaduta: accedi di nuovo (il timer locale continua)." } as const;
  const movement = await prisma.movement.findFirst({
    where: { id: movementId, userId: session.userId, type: "FLIGHT", isDraft: true },
    include: { flight: { select: { id: true } } },
  });
  if (!movement || !movement.flight) return { error: "Volo non trovato o non più pianificato." } as const;
  return { flightId: movement.flight.id, error: undefined } as const;
}

export async function setNextReport(movementId: string, nextReportAtIso: string): Promise<SetResult> {
  try {
    const found = await getOwnedPlannedFlight(String(movementId));
    if (found.error !== undefined) return { ok: false, error: found.error };
    const at = new Date(nextReportAtIso);
    if (Number.isNaN(at.getTime())) return { ok: false, error: "Orario non valido." };
    const now = new Date();
    if (at.getTime() < now.getTime() - TOLERANCE_MS) return { ok: false, error: "L'orario deve essere nel futuro." };
    if (at.getTime() > now.getTime() + MAX_AHEAD_MS) return { ok: false, error: "Massimo 24 ore avanti." };
    await prisma.acarsSession.upsert({
      where: { flightId: found.flightId! },
      create: { flightId: found.flightId!, nextReportAt: at, lastContactAt: now },
      update: { nextReportAt: at, lastContactAt: now },
    });
    return { ok: true, nextReportAt: at.toISOString(), serverNow: now.toISOString() };
  } catch {
    return { ok: false, error: "Salvataggio non riuscito. Riprova." };
  }
}

export async function clearReportTimer(movementId: string): Promise<{ ok: true; serverNow: string } | { ok: false; error: string }> {
  try {
    const found = await getOwnedPlannedFlight(String(movementId));
    if (found.error !== undefined) return { ok: false, error: found.error };
    const now = new Date();
    await prisma.acarsSession.upsert({
      where: { flightId: found.flightId! },
      create: { flightId: found.flightId!, nextReportAt: null, lastContactAt: now },
      update: { nextReportAt: null, lastContactAt: now },
    });
    return { ok: true, serverNow: now.toISOString() };
  } catch {
    return { ok: false, error: "Salvataggio non riuscito. Riprova." };
  }
}

// ---------------------------------------------------------------------------
// Stati del volo (pezzo 2): ogni azione salva un solo dato nella sessione e restituisce lo stato aggiornato.
// ---------------------------------------------------------------------------

type StateResult = { ok: true; data: AcarsData } | { ok: false; error: string; code?: AcarsErrorCode };
const FAIL_MSG = "Salvataggio non riuscito. Riprova.";

async function toAcarsData(session: AcarsSession | null): Promise<AcarsData> {
  return acarsDataFromSession(session);
}

async function loadContext(movementId: string) {
  const auth = await getSessionFromCookie();
  if (!auth) return { error: "Sessione scaduta: accedi di nuovo.", code: "auth" } as const;
  const movement = await prisma.movement.findFirst({
    where: { id: String(movementId), userId: auth.userId, type: "FLIGHT", isDraft: true },
    include: {
      flight: {
        include: {
          acarsSession: true,
          partnershipAircraft: { include: { partnership: { select: { disableSharedFund: true } } } },
        },
      },
    },
  });
  if (!movement || !movement.flight) return { error: "Volo non trovato o non più pianificato.", code: "invalid" } as const;
  return { error: undefined, userId: auth.userId, movement, flight: movement.flight, session: movement.flight.acarsSession } as const;
}

type Ctx = Exclude<Awaited<ReturnType<typeof loadContext>>, { error: string }>;

async function saveSession(ctx: Ctx, patch: Partial<Omit<AcarsSession, "id" | "flightId" | "createdAt" | "updatedAt">>): Promise<AcarsData> {
  const saved = await prisma.acarsSession.upsert({
    where: { flightId: ctx.flight.id },
    create: { flightId: ctx.flight.id, lastContactAt: new Date(), ...patch },
    update: { lastContactAt: new Date(), ...patch },
  });
  return toAcarsData(saved);
}

/** Colonne da scrivere per portare la sessione allo stato `next` quando cambia la tratta corrente (nuova tratta / annullo). */
function legsPatch(next: AcarsData) {
  const d = (v: string | null) => (v ? new Date(v) : null);
  return {
    legsJson: serializeLegs(next),
    engineOn: d(next.engineOn),
    takeoffAt: d(next.takeoffAt),
    landingAt: d(next.landingAt),
    engineOff: d(next.engineOff),
    hobbsEndMinutes: next.hobbsEndMinutes,
    fuelStartLiters: next.fuelStartLiters,
    fuelEndLiters: next.fuelEndLiters,
  };
}

/** Controlli per l'Engine Start di una nuova tratta: la tratta corrente deve essere in Parking con il carburante di arrivo. */
function checkNewLeg(data: AcarsData, fuelStart: number | null | undefined, at: Date, ctx: Ctx): void {
  if (stateOf(data) !== "Parking") throw new ValidationError("Nuova tratta: serve prima Engine Off (Parking).");
  const limit = legLimitError(data);
  if (limit) throw new ValidationError(limit);
  if (data.fuelEndLiters === null) throw new ValidationError("Nuova tratta: registra prima il carburante a bordo all'atterraggio.");
  if (fuelStart === null || fuelStart === undefined) throw new ValidationError("Il carburante a bordo alla partenza è obbligatorio.");
  const aircraft = ctx.flight.partnershipAircraft;
  if (!Number.isInteger(fuelStart) || fuelStart < 0 || fuelStart > MAX_TECHNICAL_LITERS) throw new ValidationError("Carburante alla partenza: valore non valido.");
  if (aircraft && fuelStart > aircraftLimit(aircraft.tankCapacityLiters)) {
    throw new ValidationError(`Carburante alla partenza: il valore massimo è ${aircraftLimit(aircraft.tankCapacityLiters)}.`);
  }
  if (data.engineOff && at.getTime() < new Date(data.engineOff).getTime()) throw new ValidationError("Motore acceso prima del motore spento della tratta precedente.");
}

/**
 * «Take-off again»: da Landed, a motore acceso. Restituisce i dati con la nuova tratta aperta o lancia un ValidationError.
 * `flightDate` null = online (istante del server): come per gli altri pulsanti, nessuna finestra attorno alla data del volo.
 */
function buildTakeoffAgain(data: AcarsData, at: Date, flightDate: Date | null, now: Date): AcarsData {
  if (stateOf(data) !== "Landed") throw new ValidationError("Take-off again: possibile solo dopo l'atterraggio, a motore acceso.");
  const limit = legLimitError(data);
  if (limit) throw new ValidationError(limit);
  const next = takeoffAgainLeg(data, at.toISOString());
  const bad = validateInstant("takeoffAt", at, flightDate, next, now);
  if (bad) throw new ValidationError(bad);
  return next;
}

function checkUndoLeg(data: AcarsData): void {
  if (data.legs.length === 0) throw new ValidationError("Nessuna tratta da riaprire.");
  // Dopo «Take-off again» la tratta nasce già in Enroute (motore mai spento), altrimenti in Departure.
  const from = isEngineRunningLeg(data) ? "Enroute" : "Departure";
  if (stateOf(data) !== from) throw new ValidationError(`Back alla tratta precedente: possibile solo da ${from}.`);
}

/** Tratta partita a motore acceso: non ha un'accensione e il decollo, che la apre, si corregge ma non si cancella. */
function engineRunningError(data: AcarsData, kind: TimeKind, clear: boolean): string | null {
  if (!isEngineRunningLeg(data)) return null;
  if (kind === "engineOn" && !clear) return "In questa tratta il motore era già acceso: Engine Start non serve.";
  if (kind === "takeoffAt" && clear) return "Il decollo di questa tratta non si cancella: usa Back per tornare all'atterraggio precedente.";
  return null;
}

/** Engine Start di una nuova tratta (online): chiude la tratta corrente (Parking) e ne apre una. `legIndex` rende l'azione idempotente. */
export async function newLeg(movementId: string, legIndex: number, fuelStartLiters: number | null): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    const data = await toAcarsData(ctx.session);
    if (data.legs.length > legIndex) return { ok: true, data };
    if (data.legs.length !== legIndex) return { ok: false, error: "Tratte non allineate: ricarica la pagina." };
    const at = new Date();
    checkNewLeg(data, fuelStartLiters, at, ctx);
    return { ok: true, data: await saveSession(ctx, legsPatch(startNextLeg(data, at.toISOString(), fuelStartLiters as number))) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

/** «Take-off again» (online): da Landed apre una nuova tratta già in volo, senza spegnere il motore. Idempotente per `legIndex`. */
export async function takeoffAgain(movementId: string, legIndex: number): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    const data = await toAcarsData(ctx.session);
    if (data.legs.length > legIndex) return { ok: true, data };
    if (data.legs.length !== legIndex) return { ok: false, error: "Tratte non allineate: ricarica la pagina." };
    const at = new Date();
    return { ok: true, data: await saveSession(ctx, legsPatch(buildTakeoffAgain(data, at, null, at))) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

/** Back all'inizio di una tratta successiva: la precedente torna corrente (Parking, o Landed dopo «Take-off again»). Idempotente per `legIndex`. */
export async function undoLeg(movementId: string, legIndex: number): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    const data = await toAcarsData(ctx.session);
    if (data.legs.length <= legIndex) return { ok: true, data };
    checkUndoLeg(data);
    return { ok: true, data: await saveSession(ctx, legsPatch(undoNextLeg(data))) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

const TIME_KINDS: TimeKind[] = ["engineOn", "takeoffAt", "landingAt", "engineOff"];

/** Orario di un passaggio: «ADESSO» (istante del server) oppure HH:MM digitato. Sempre correggibile. */
export async function setTime(
  movementId: string,
  kind: TimeKind,
  mode: "now" | "typed",
  hhmm?: string
): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    if (!TIME_KINDS.includes(kind)) return { ok: false, error: "Voce non valida." };
    const data = await toAcarsData(ctx.session);
    const denied = engineRunningError(data, kind, false);
    if (denied) return { ok: false, error: denied };
    const now = new Date();
    let at = now;
    if (mode === "typed") {
      // Istante precedente della catena (la voce corrente esclusa) per gestire la mezzanotte.
      const prevIso = previousInstant(data, kind);
      const r = resolveTypedTime(String(hhmm ?? ""), ctx.movement.date, prevIso ? new Date(prevIso) : null, now);
      if (!r.ok) return { ok: false, error: r.error };
      at = r.at;
    }
    const next = { ...data, [kind]: at.toISOString() };
    const check = [...checkTimes(next).errors, ...checkLegChain(next)];
    if (check.length > 0) return { ok: false, error: check[0] };
    return { ok: true, data: await saveSession(ctx, { [kind]: at }) };
  } catch {
    return { ok: false, error: FAIL_MSG };
  }
}

export async function clearTime(movementId: string, kind: TimeKind): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    if (!TIME_KINDS.includes(kind)) return { ok: false, error: "Voce non valida." };
    const denied = engineRunningError(await toAcarsData(ctx.session), kind, true);
    if (denied) return { ok: false, error: denied };
    return { ok: true, data: await saveSession(ctx, { [kind]: null }) };
  } catch {
    return { ok: false, error: FAIL_MSG };
  }
}

export type ValuesPatch = {
  fuelStartLiters?: number | null;
  fuelEndLiters?: number | null;
  fuelHangarStartLiters?: number | null;
  fuelHangarEndLiters?: number | null;
  hobbsStart?: { hours: number; minutes: number } | null;
  hobbsEnd?: { hours: number; minutes: number } | null;
};

/**
 * Validazione condivisa di carburante e orametro (usata da saveValues e dalla sincronizzazione della coda):
 * restituisce il patch da scrivere oppure lancia un Error con il messaggio per l'utente.
 */
function buildValuesUpdate(ctx: Ctx, data: AcarsData, patch: ValuesPatch, start: boolean): Record<string, number | Date | null> {
  const aircraft = ctx.flight.partnershipAircraft;
  const update: Record<string, number | Date | null> = {};

  const liters = (key: "fuelStartLiters" | "fuelEndLiters" | "fuelHangarStartLiters" | "fuelHangarEndLiters", label: string, hangar: boolean) => {
    if (!(key in patch)) return;
    const v = patch[key];
    if (v === null || v === undefined) {
      update[key] = null;
      return;
    }
    if (!Number.isFinite(v) || v < 0 || v > MAX_TECHNICAL_LITERS || !Number.isInteger(v)) {
      throw new ValidationError(`${label}: valore non valido.`);
    }
    if (hangar && !aircraft) throw new ValidationError("Il carburante in hangar riguarda solo gli aerei di società.");
    if (aircraft) {
      const limit = hangar ? tanksLimit(aircraft.hangarCapacityLiters) : aircraftLimit(aircraft.tankCapacityLiters);
      if (v > limit) throw new ValidationError(`${label}: il valore massimo è ${limit}.`);
    }
    update[key] = v;
  };
  liters("fuelStartLiters", "Carburante alla partenza", false);
  liters("fuelEndLiters", "Carburante all'arrivo", false);
  liters("fuelHangarStartLiters", "Hangar alla partenza", true);
  liters("fuelHangarEndLiters", "Hangar a fine volo", true);

  const hobbs = (key: "hobbsStartMinutes" | "hobbsEndMinutes", p: { hours: number; minutes: number } | null | undefined, label: string) => {
    if (p === undefined) return;
    if (p === null) {
      update[key] = null;
      return;
    }
    const m = hobbsToMinutes(p.hours, p.minutes);
    if (m === null) throw new ValidationError(`${label}: ore intere e minuti da 0 a 59.`);
    update[key] = m;
  };
  hobbs("hobbsStartMinutes", patch.hobbsStart, "Orametro di partenza");
  hobbs("hobbsEndMinutes", patch.hobbsEnd, "Orametro di arrivo");
  const hs = "hobbsStartMinutes" in update ? (update.hobbsStartMinutes as number | null) : data.hobbsStartMinutes;
  const he = "hobbsEndMinutes" in update ? (update.hobbsEndMinutes as number | null) : data.hobbsEndMinutes;
  if (hs !== null && he !== null && he <= hs) {
    throw new ValidationError("L'orametro di arrivo deve essere maggiore di quello di partenza.");
  }

  if (start) {
    const fuelStart = "fuelStartLiters" in update ? update.fuelStartLiters : data.fuelStartLiters;
    if (fuelStart === null || fuelStart === undefined) throw new ValidationError("Il carburante a bordo alla partenza è obbligatorio.");
    if (!data.startedAt) update.startedAt = new Date();
  }
  return update;
}

/** Salva carburante e orametro (correggibili sempre). `start: true` = «Prosegui / Avvia volo». */
export async function saveValues(movementId: string, patch: ValuesPatch, start = false): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error, code: ctx.code };
    const data = await toAcarsData(ctx.session);
    const update = buildValuesUpdate(ctx, data, patch, start);
    return { ok: true, data: await saveSession(ctx, update) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

// ---------------------------------------------------------------------------
// Coda offline: sincronizzazione degli eventi accodati dal client (in ordine, idempotenti).
// ---------------------------------------------------------------------------

export type SyncResult =
  | { ok: true; data: AcarsData; applied: string[]; failed: { id: string; code: "invalid"; error: string }[] }
  | { ok: false; code: AcarsErrorCode; error: string; interrupted?: { data: AcarsData; applied: string[] } };

const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
// Finestra di validità di un orario rispetto alla DATA DEL VOLO (non rispetto a «adesso»: gli eventi arrivano in ritardo).
const WINDOW_BEFORE_MS = 12 * 60 * 60 * 1000;
const WINDOW_AFTER_MS = 36 * 60 * 60 * 1000;

/** Validazione condivisa di un istante: non nel futuro (+10 min), nella finestra attorno alla data del volo (se indicata), catena coerente. */
function validateInstant(kind: TimeKind, at: Date, flightDate: Date | null, data: AcarsData, now: Date): string | null {
  if (Number.isNaN(at.getTime())) return "Orario non valido.";
  if (at.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) return "L'orario non può essere nel futuro.";
  if (flightDate && (at.getTime() < flightDate.getTime() - WINDOW_BEFORE_MS || at.getTime() > flightDate.getTime() + WINDOW_AFTER_MS)) {
    return "L'orario è troppo lontano dalla data del volo.";
  }
  const next = { ...data, [kind]: at.toISOString() };
  return [...checkTimes(next).errors, ...checkLegChain(next)][0] ?? null;
}

/**
 * Applica in ordine gli eventi della coda. Ogni evento è idempotente (imposta un valore, non lo somma): se la risposta
 * si perde il client lo rimanda e il risultato non cambia. Conflitto: ogni evento porta il valore base che il client
 * vedeva (`expected`); è un conflitto solo se il valore sul server è diverso sia dal base sia dal nuovo valore (se è già
 * uguale al nuovo, l'evento è già applicato). Codici: auth = fermarsi e conservare la coda; network = riprovare più tardi
 * (un guasto a metà lotto restituisce comunque `interrupted` con gli eventi già applicati); invalid = l'evento non è
 * applicabile e resta visibile (se riguarda tutto il volo, è terminale).
 */
export async function syncAcarsEvents(movementId: string, events: unknown[]): Promise<SyncResult> {
  let data: AcarsData | null = null;
  const applied: string[] = [];
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, code: ctx.code, error: ctx.error };
    const list: QueuedEvent[] = parseQueuedEvents(events).slice(0, MAX_QUEUE_EVENTS);
    data = await toAcarsData(ctx.session);
    const flightDate = ctx.movement.date;
    const failed: { id: string; code: "invalid"; error: string }[] = [];

    const same = (cur: unknown, v: unknown, isTime: boolean) =>
      isTime && cur && v ? new Date(String(cur)).getTime() === new Date(String(v)).getTime() : cur === v;
    // Vero se il server ha già un valore che non è né quello atteso dal client né quello nuovo.
    const conflicts = (ev: QueuedEvent, key: string, next: unknown, isTime: boolean) => {
      if (ev.force || !ev.expected || !(key in ev.expected)) return false;
      const cur = (data as Record<string, unknown>)[key] ?? null;
      return !same(cur, next, isTime) && !same(cur, ev.expected[key], isTime);
    };

    // Se una nuova tratta (o il suo annullo) viene rifiutata, tutti gli eventi seguenti dipendono da essa: invalid a cascata.
    let cascade = false;
    const done = lastRecordedRestart(data, list);
    for (const [i, ev] of list.entries()) {
      // Lotto rinviato: già elaborato prima di una ripartenza registrata, riapplicarlo toccherebbe la tratta nuova.
      if (i <= done) {
        applied.push(ev.id);
        continue;
      }
      try {
        const now = new Date();
        if (cascade) throw new ValidationError("Dipende da un evento di tratta rifiutato: scegli Riprova o Elimina in ordine.");
        if (ev.op === "newLeg") {
          if (data.legs.length > ev.legIndex) {
            applied.push(ev.id);
            continue;
          }
          if (data.legs.length !== ev.legIndex) throw new ValidationError("Tratte non allineate con il server.");
          const at = new Date(ev.at);
          if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) throw new ValidationError("L'orario non può essere nel futuro.");
          checkNewLeg(data, ev.fuelStartLiters, at, ctx);
          data = await saveSession(ctx, legsPatch(startNextLeg(data, at.toISOString(), ev.fuelStartLiters as number)));
        } else if (ev.op === "takeoffAgain") {
          if (data.legs.length > ev.legIndex) {
            applied.push(ev.id);
            continue;
          }
          if (data.legs.length !== ev.legIndex) throw new ValidationError("Tratte non allineate con il server.");
          data = await saveSession(ctx, legsPatch(buildTakeoffAgain(data, new Date(ev.at), flightDate, now)));
        } else if (ev.op === "undoLeg") {
          if (data.legs.length <= ev.legIndex) {
            applied.push(ev.id);
            continue;
          }
          checkUndoLeg(data);
          data = await saveSession(ctx, legsPatch(undoNextLeg(data)));
        } else if (ev.op === "time") {
          const at = new Date(ev.at);
          if (same(data[ev.kind], at.toISOString(), true)) {
            applied.push(ev.id);
            continue;
          }
          const bad = engineRunningError(data, ev.kind, false) ?? validateInstant(ev.kind, at, flightDate, data, now);
          if (bad) throw new ValidationError(bad);
          if (conflicts(ev, ev.kind, at.toISOString(), true)) {
            throw new ValidationError("Sul server risulta già un orario diverso: scegli Riprova per sovrascrivere o Elimina.");
          }
          data = await saveSession(ctx, { [ev.kind]: at });
        } else if (ev.op === "clearTime") {
          if (!TIME_KINDS.includes(ev.kind)) throw new ValidationError("Voce non valida.");
          if (data[ev.kind] === null) {
            applied.push(ev.id);
            continue;
          }
          const denied = engineRunningError(data, ev.kind, true);
          if (denied) throw new ValidationError(denied);
          if (conflicts(ev, ev.kind, null, true)) {
            throw new ValidationError("Sul server risulta un orario diverso da quello visto: scegli Riprova per cancellarlo o Elimina.");
          }
          data = await saveSession(ctx, { [ev.kind]: null });
        } else {
          const update = buildValuesUpdate(ctx, data, ev.patch, ev.start);
          if (ev.start && update.startedAt) update.startedAt = new Date(ev.createdAt);
          const clash = Object.entries(update).some(([k, v]) => k !== "startedAt" && conflicts(ev, k, v, false));
          if (clash) throw new ValidationError("Sul server risultano valori diversi: scegli Riprova per sovrascrivere o Elimina.");
          data = await saveSession(ctx, update);
        }
        applied.push(ev.id);
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        if (ev.op === "newLeg" || ev.op === "takeoffAgain" || ev.op === "undoLeg") cascade = true;
        failed.push({ id: ev.id, code: "invalid", error: e.message });
      }
    }
    return { ok: true, data, applied, failed };
  } catch {
    // Guasto a metà lotto: gli eventi già applicati restano applicati e il client li toglie dalla coda.
    return { ok: false, code: "network", error: FAIL_MSG, ...(data && applied.length > 0 ? { interrupted: { data, applied } } : {}) };
  }
}

export type RefuelInput = {
  when: "before" | "after";
  source: "tanks" | "own";
  liters: number;
  /** Solo "tanks": valori noti/digitati prima del rifornimento. */
  tanksBeforeLiters?: number | null;
  aircraftBeforeLiters?: number | null;
  /** Solo "own": prezzo totale pagato (solo aerei di società con cassa comune disattivata). */
  pricePaid?: number | null;
};

export type RefuelResult =
  | { ok: true; data: AcarsData; onboardLiters: number | null; hangarLiters: number | null }
  | { ok: false; error: string };

/**
 * Rifornimento prima del decollo o dopo l'atterraggio.
 * - con taniche di società (solo società): scrive un PartnershipFuelLog (kind AIRCRAFT) con la logica di createRefuel;
 *   l'orario è clampato attorno alla data del volo (la data del volo non cambia).
 * - senza taniche: i litri si sommano a `enRouteLiters` (stesso campo del «rifornimento in rotta» del logbook) e il
 *   prezzo a `enRoutePricePaid`; alla conferma diventano la spesa del socio come già avviene oggi.
 */
export async function addRefuel(movementId: string, input: RefuelInput): Promise<RefuelResult> {
  try {
    const auth = await getSessionFromCookie();
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined || !auth) return { ok: false, error: ctx.error ?? "Sessione scaduta." };
    const liters = Number(input.liters);
    if (!Number.isFinite(liters) || !(liters > 0) || liters > MAX_TECHNICAL_LITERS) {
      return { ok: false, error: "Litri: inserisci un valore maggiore di zero." };
    }
    const aircraft = ctx.flight.partnershipAircraft;
    const data = await toAcarsData(ctx.session);
    // Rifornimento solo a terra tra le tratte: Preflight (prima del primo Engine Start) e Parking.
    const st = stateOf(data);
    if (st !== "Preflight" && st !== "Parking") return { ok: false, error: "Il rifornimento è possibile solo in Preflight e Parking." };

    if (input.source === "tanks") {
      if (!aircraft) return { ok: false, error: "Le taniche di società sono solo per gli aerei di società." };
      const tb = input.tanksBeforeLiters;
      const ab = input.aircraftBeforeLiters;
      if (tb === null || tb === undefined || ab === null || ab === undefined) {
        return { ok: false, error: "Servono i litri nelle taniche e a bordo prima del rifornimento." };
      }
      if (liters > tb) return { ok: false, error: "Le taniche non hanno abbastanza litri." };
      const form = new FormData();
      form.set("aircraftId", aircraft.id);
      form.set("kind", "AIRCRAFT");
      form.set("tanksBeforeLiters", String(tb));
      form.set("aircraftBeforeLiters", String(ab));
      form.set("tanksAfterLiters", String(Math.round((tb - liters) * 10) / 10));
      form.set("aircraftAfterLiters", String(Math.round((ab + liters) * 10) / 10));
      const at = refuelInstant(input.when, ctx.movement.date, new Date());
      const { partnershipId } = await createRefuelFromFormData({ id: ctx.userId }, form, { refueledAt: at });
      revalidatePath("/logbook");
      revalidatePath(`/societa/${partnershipId}`);
      // In Parking i litri da taniche restano sulla tratta (finiscono nel consumo del volo, non nella spesa del socio).
      const tanksPatch = st === "Parking" ? { legsJson: serializeLegs({ ...data, stopTanksLiters: data.stopTanksLiters + liters }) } : {};
      return {
        ok: true,
        data: await saveSession(ctx, tanksPatch),
        onboardLiters: Math.round((ab + liters) * 10) / 10,
        hangarLiters: Math.round((tb - liters) * 10) / 10,
      };
    }

    const priceNeeded = isFuelExpenseEligible({
      isWorkshop: ctx.flight.isWorkshop,
      isCompanyAircraft: !!aircraft,
      disableSharedFund: !!aircraft?.partnership.disableSharedFund,
      isDraft: false,
      enRouteLiters: liters,
    });
    let price = 0;
    if (priceNeeded) {
      const p = input.pricePaid === null || input.pricePaid === undefined ? null : Number(input.pricePaid);
      if (p === null || !Number.isFinite(p) || !(p > 0) || p > 100000) {
        return { ok: false, error: "Prezzo pagato: inserisci un importo maggiore di zero." };
      }
      price = Math.round(p * 100) / 100;
    }
    const total = (data.enRouteLiters ?? 0) + liters;
    // Una sola tratta: il totale non supera il serbatoio (come prima). Con più tratte il limite vale per il singolo rifornimento.
    const multi = data.legs.length > 0 || st === "Parking";
    if (aircraft && (multi ? liters : total) > aircraftLimit(aircraft.tankCapacityLiters)) {
      return { ok: false, error: `Rifornimento: ${multi ? "il valore" : "il totale"} supera il massimo di ${aircraftLimit(aircraft.tankCapacityLiters)} L.` };
    }
    // Rifornimento esterno al Parking: registrato prima dell'arrivo digitato = entra nel consumo; dopo = solo spesa del socio.
    const afterArrival = st === "Parking" && data.fuelEndLiters !== null;
    const next = await saveSession(ctx, {
      ...(afterArrival ? {} : { enRouteLiters: total }),
      ...(st === "Parking"
        ? { legsJson: serializeLegs(afterArrival ? { ...data, stopAfterLiters: data.stopAfterLiters + liters } : { ...data, stopOwnLiters: data.stopOwnLiters + liters }) }
        : {}),
      ...(priceNeeded ? { enRoutePricePaid: Math.round(((data.enRoutePricePaid ?? 0) + price) * 100) / 100 } : {}),
    });
    return { ok: true, data: next, onboardLiters: null, hangarLiters: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

export type FinalizeResult =
  | { ok: true; confirmed: true; flightEditHref: string }
  | { ok: true; confirmed: false; reasons: string[]; flightEditHref: string }
  | { ok: false; error: string };

/**
 * «Conferma e chiudi». Mai automatica. Il server rivalida tutto con canConfirm.
 * - confermabile: scrive il Flight con le stesse regole di saveFlight (costi, snapshot prezzo, spesa di rifornimento)
 *   ed esce dalla bozza (la data del volo non cambia);
 * - non confermabile: il volo resta pianificato; si copiano solo i dati che il form bozza non perde (gli orari),
 *   gli altri restano nella sessione e il logbook li precompila.
 */
export async function finalizeFlight(movementId: string): Promise<FinalizeResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error };
    const { flight, movement } = ctx;
    const data = await toAcarsData(ctx.session);
    const aircraft = flight.partnershipAircraft;
    const href = `/edit-flight/${movement.id}`;
    const verdict = canConfirm(data, {
      isCompanyAircraft: !!aircraft,
      tankCapacityLiters: aircraft?.tankCapacityLiters ?? null,
      hangarCapacityLiters: aircraft?.hangarCapacityLiters ?? null,
      instructorMinutes: flight.instructorMinutes,
    });
    // Non sovrascrivere con null gli orari già presenti nel Flight.
    // Volo intero: primo accensione/decollo, ultimo atterraggio/spegnimento (gli orari delle tappe restano nella sessione).
    const ft = flightTimes(data);
    const timesData: { engineOn?: Date; takeoffAt?: Date; landingAt?: Date; engineOff?: Date } = {};
    if (ft.engineOn) timesData.engineOn = new Date(ft.engineOn);
    if (ft.takeoffAt) timesData.takeoffAt = new Date(ft.takeoffAt);
    if (ft.landingAt) timesData.landingAt = new Date(ft.landingAt);
    if (ft.engineOff) timesData.engineOff = new Date(ft.engineOff);
    const multiLeg = data.legs.length > 0;

    if (!verdict.ok) {
      await prisma.flight.updateMany({ where: { id: flight.id, movement: { isDraft: true } }, data: timesData });
      revalidatePath("/logbook");
      return { ok: true, confirmed: false, reasons: verdict.reasons, flightEditHref: href };
    }

    const hs = data.hobbsStartMinutes as number;
    const he = data.hobbsEndMinutes as number;
    const durationMinutes = he - hs;
    const isWorkshop = flight.isWorkshop && !!aircraft;
    const fuelInput = {
      // Primo carburante di partenza e ultimo di arrivo; enRoute = somma dei rifornimenti, quindi consumo = somma per tratta.
      fuelStartLiters: multiLeg ? data.legs[0].fuelStartLiters : data.fuelStartLiters,
      fuelEnRouteLiters: isWorkshop ? null : flightEnRouteLiters(data),
      fuelEndLiters: data.fuelEndLiters,
      fuelHangarLiters: aircraft ? data.fuelHangarEndLiters : null,
    };
    if (aircraft) validateFuelLimits(aircraft, multiLeg ? { ...fuelInput, fuelEnRouteLiters: null } : fuelInput);
    const hasRealFuel = !!aircraft && realBurnLiters(fuelInput) !== null;
    const instructorCost = (flight.instructorMinutes / 60) * Number(flight.instructorRateApplied);
    const formRentalCost = (durationMinutes / 60) * Number(flight.rentalRateApplied);
    const priceApplied = aircraft
      ? resolveFuelPriceSnapshot({ fuel: fuelInput, currentPrice: aircraft.fuelPricePerLiter })
      : null;
    const costs = computeCompanyCosts({
      isWorkshop,
      aircraft: aircraft
        ? {
            hourlyFuelCost: Number(aircraft.hourlyFuelCost),
            hourlyMaintCost: Number(aircraft.hourlyMaintCost),
            hourlyEngineFund: Number(aircraft.hourlyEngineFund),
            tankCapacityLiters: aircraft.tankCapacityLiters,
            hangarCapacityLiters: aircraft.hangarCapacityLiters,
            disableSharedFund: aircraft.partnership.disableSharedFund,
          }
        : undefined,
      hasRealFuel,
      fuelPriceApplied: priceApplied,
      fuel: fuelInput,
      durationMinutes,
      instructorCost,
      formRentalCost,
      formTotalCost: formRentalCost + instructorCost,
    });
    const movementAmount = aircraft ? -(instructorCost || 0) : -costs.totalCost;
    const expenseEligible = isFuelExpenseEligible({
      isWorkshop,
      isCompanyAircraft: !!aircraft,
      disableSharedFund: !!aircraft?.partnership.disableSharedFund,
      isDraft: false,
      enRouteLiters: isWorkshop || ownRefuelLiters(data) === 0 ? null : ownRefuelLiters(data),
    });
    const expenseAmount = expenseEligible && (data.enRoutePricePaid ?? 0) > 0 ? (data.enRoutePricePaid as number) : null;

    const done = await prisma.$transaction(async (tx) => {
      // Guardia anti doppio invio: solo chi trova ancora la bozza prosegue.
      const guard = await tx.movement.updateMany({
        where: { id: movement.id, isDraft: true },
        data: { isDraft: false, amount: movementAmount },
      });
      if (guard.count === 0) return false;
      await tx.flight.update({
        where: { id: flight.id },
        data: {
          ...timesData,
          inputMode: "HOBBS",
          hobbsStartMinutes: hs,
          hobbsEndMinutes: he,
          durationMinutes,
          rentalCost: costs.rentalCost,
          totalCost: costs.totalCost,
          instructorCost,
          ...fuelInput,
          fuelPriceApplied: priceApplied,
        },
      });
      if (expenseAmount !== null && aircraft) {
        const expense = {
          partnershipId: aircraft.partnershipId,
          userId: movement.userId,
          recipientId: null,
          amount: expenseAmount,
          type: "MEMBER_EXPENSE_HOURS",
          description: fuelExpenseDescription({
            date: movement.date,
            liters: ownRefuelLiters(data),
            registration: flight.aircraftRegistration,
          }),
          date: movement.date,
        };
        await tx.partnershipTransaction.upsert({
          where: { flightId: flight.id },
          create: { ...expense, flightId: flight.id },
          update: expense,
        });
      } else {
        await tx.partnershipTransaction.deleteMany({ where: { flightId: flight.id } });
      }
      return true;
    });
    if (!done) return { ok: false, error: "Volo già confermato." };
    revalidatePath("/logbook");
    if (aircraft) revalidatePath(`/societa/${aircraft.partnershipId}`);
    return { ok: true, confirmed: true, flightEditHref: href };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
  }
}

/** «Esci»: per quel volo l'ACARS non si riapre da solo (se il volo è già in corso vale solo fino al prossimo caricamento). */
export async function dismissAcars(movementId: string): Promise<{ ok: boolean }> {
  const ctx = await loadContext(movementId);
  if (ctx.error) return { ok: false };
  await prisma.acarsSession.upsert({
    where: { flightId: ctx.flight.id },
    create: { flightId: ctx.flight.id, dismissedAt: new Date() },
    update: { dismissedAt: new Date() },
  });
  return { ok: true };
}

export type GpxFileInfo = { id: string; name: string; size: number };

/** Coordinate dei luoghi richiesti (per orientare dep/arr nell'anteprima GPX). Richiede sessione. */
export async function getPlaceCoords(
  places: string[]
): Promise<Record<string, { lat: number; lon: number } | null>> {
  const session = await getSessionFromCookie();
  if (!session) return {};
  const names = Array.from(
    new Set(
      (Array.isArray(places) ? places : [])
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim().toUpperCase().slice(0, 60))
        .filter(Boolean)
    )
  ).slice(0, 4);
  const customLocations = await prisma.customLocation.findMany({ where: { userId: session.userId } });
  const out: Record<string, { lat: number; lon: number } | null> = {};
  await Promise.all(
    names.map(async (n) => {
      try {
        out[n] = await resolveCoords(n, customLocations);
      } catch {
        out[n] = null;
      }
    })
  );
  return out;
}

const flightPlaceCache = new Map<string, { lat: number; lon: number } | null>();
async function resolveFlightPlace(
  name: string,
  customLocations: Array<{ name: string; lat: number; lon: number }>,
): Promise<{ lat: number; lon: number } | null> {
  const key = name.trim().toUpperCase();
  const custom = customLocations.find((l) => l.name === key);
  if (custom || ITALIAN_AIRPORTS[key]) return resolveCoords(key, customLocations);
  if (flightPlaceCache.has(key)) return flightPlaceCache.get(key)!;
  try {
    const c = await resolveCoords(key, customLocations, 3000);
    if (flightPlaceCache.size > 500) flightPlaceCache.clear();
    if (c) flightPlaceCache.set(key, c); // gli insuccessi non si memorizzano (potrebbero essere timeout)
    return c;
  } catch {
    return null;
  }
}

/**
 * Nomi di primo e ultimo punto di ogni traccia (anteprima GPX). Cascata: luoghi del volo (partenza,
 * tappe, destinazione) entro 5 km, altri luoghi noti dell'utente e aeroporti, reverse geocoding,
 * coordinate abbreviate. Per ogni traccia [nome primo punto, nome ultimo punto]. Richiede sessione.
 */
export async function getTrackEndpointNames(input: {
  tracks: { first: { lat: number; lon: number }; last: { lat: number; lon: number } }[];
  /** Luoghi del volo corrente (partenza, tappe, destinazione) come scritti nel form. */
  flightPlaces?: string[];
  /** In alternativa (ACARS): i luoghi si leggono dal volo, solo se del proprietario. */
  movementId?: string;
}): Promise<[string, string][]> {
  const session = await getSessionFromCookie();
  if (!session) return [];
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 180;
  const tracks = (Array.isArray(input?.tracks) ? input.tracks : []).slice(0, 10).map((t) =>
    t && num(t.first?.lat) && num(t.first?.lon) && num(t.last?.lat) && num(t.last?.lon) ? t : null,
  );
  const clean = (v: unknown) => (typeof v === "string" ? v.trim().toUpperCase().slice(0, 60) : "");

  let flightNames: string[] = (Array.isArray(input?.flightPlaces) ? input.flightPlaces : []).map(clean).filter(Boolean).slice(0, 12);
  if (input?.movementId) {
    const mv = await prisma.movement.findFirst({
      where: { id: String(input.movementId), userId: session.userId, type: "FLIGHT" },
      include: { flight: { select: { takeoffPlace: true, arrivalPlace: true, intermediatePlaces: true } } },
    });
    if (mv?.flight) {
      flightNames = [
        mv.flight.takeoffPlace,
        ...(mv.flight.intermediatePlaces ?? "").split(","),
        mv.flight.arrivalPlace,
      ].map(clean).filter(Boolean).slice(0, 12);
    }
  }

  const customLocations = await prisma.customLocation.findMany({ where: { userId: session.userId } });
  // Luoghi noti: solo custom location e aeroporti (nessuna rete per i nomi liberi dello storico).
  // Luoghi del volo: deduplicati, risolti uno alla volta con timeout e cache in memoria.
  const candidates: PlaceCandidate[] = [];
  for (const n of Array.from(new Set(flightNames))) {
    const c = await resolveFlightPlace(n, customLocations);
    if (c) candidates.push({ name: n, lat: c.lat, lon: c.lon, source: "flight" });
  }
  customLocations.forEach((c) => candidates.push({ name: c.name.toUpperCase(), lat: c.lat, lon: c.lon, source: "known" }));
  Object.values(ITALIAN_AIRPORTS).forEach((a) => candidates.push({ name: a.name.toUpperCase(), lat: a.lat, lon: a.lon, source: "known" }));

  const resolveOne = async (p: { lat: number; lon: number }) =>
    nameForCoord(p.lat, p.lon, candidates) ?? (await reverseGeocode(p.lat, p.lon)) ?? formatCoordLabel(p.lat, p.lon);

  return Promise.all(
    tracks.map(async (t): Promise<[string, string]> =>
      t ? [await resolveOne(t.first), await resolveOne(t.last)] : ["", ""],
    ),
  );
}

/** Aggiunge file GPX a un volo del proprietario (anche già confermato; non ai voli officina). */
export async function uploadFlightGpx(
  movementId: string,
  formData: FormData
): Promise<{ ok: true; files: GpxFileInfo[] } | { ok: false; error: string }> {
  try {
    const session = await getSessionFromCookie();
    if (!session) return { ok: false, error: "Sessione scaduta: accedi di nuovo." };
    const movement = await prisma.movement.findFirst({
      where: { id: String(movementId), userId: session.userId, type: "FLIGHT" },
      include: { flight: { select: { id: true, isWorkshop: true } } },
    });
    if (!movement || !movement.flight) return { ok: false, error: "Volo non trovato." };
    if (movement.flight.isWorkshop) return { ok: false, error: "I voli officina non hanno tracce GPX." };
    const files = formData
      .getAll("gpxFiles")
      .filter((f): f is File => f instanceof File && f.size > 0);
    if (files.length === 0) return { ok: false, error: "Nessun file selezionato." };
    const saved = await prisma.$transaction((tx) => saveGpxFiles(tx, movement.flight!.id, files));
    revalidatePath("/map");
    revalidatePath("/logbook");
    return { ok: true, files: saved };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Salvataggio del GPX non riuscito. Riprova." };
  }
}

/** Elimina un file GPX (solo se il volo è del proprietario). */
export async function deleteFlightGpx(gpxId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const session = await getSessionFromCookie();
    if (!session) return { ok: false, error: "Sessione scaduta: accedi di nuovo." };
    const target = await prisma.flightGpxFile.findFirst({
      where: { id: String(gpxId), flight: { movement: { userId: session.userId } } },
      select: { flight: { select: { movementId: true } } },
    });
    if (!target) return { ok: false, error: "File non trovato." };
    await prisma.flightGpxFile.deleteMany({
      where: { id: String(gpxId), flight: { movement: { userId: session.userId } } },
    });
    revalidatePath("/map");
    revalidatePath("/logbook");
    revalidatePath(`/edit-flight/${target.flight.movementId}`);
    return { ok: true };
  } catch {
    return { ok: false, error: "Eliminazione non riuscita. Riprova." };
  }
}

/** Contenuto di un file GPX per la visualizzazione (proprietario o ADMIN della partnership dell'aereo). */
export async function getFlightGpxContent(
  gpxId: string
): Promise<{ ok: true; name: string; content: string } | { ok: false; error: string }> {
  try {
    const session = await getSessionFromCookie();
    if (!session) return { ok: false, error: "Sessione scaduta: accedi di nuovo." };
    const file = await prisma.flightGpxFile.findUnique({
      where: { id: String(gpxId) },
      select: {
        name: true,
        content: true,
        flight: { select: { partnershipAircraftId: true, movement: { select: { userId: true } } } },
      },
    });
    if (!file) return { ok: false, error: "File non trovato." };
    const allowed = await canAccessFlightMovement(session.userId, {
      userId: file.flight.movement.userId,
      flight: { partnershipAircraftId: file.flight.partnershipAircraftId },
    });
    if (!allowed) return { ok: false, error: "File non trovato." };
    return { ok: true, name: file.name, content: Buffer.from(file.content).toString("utf8") };
  } catch {
    return { ok: false, error: "Impossibile aprire il file. Riprova." };
  }
}
