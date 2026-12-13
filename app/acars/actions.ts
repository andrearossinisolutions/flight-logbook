"use server";

import { revalidatePath } from "next/cache";
import type { AcarsSession } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSessionFromCookie } from "@/lib/auth";
import {
  canConfirm,
  checkTimes,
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

type StateResult = { ok: true; data: AcarsData } | { ok: false; error: string };
const FAIL_MSG = "Salvataggio non riuscito. Riprova.";

async function toAcarsData(session: AcarsSession | null): Promise<AcarsData> {
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  return {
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

async function loadContext(movementId: string) {
  const auth = await getSessionFromCookie();
  if (!auth) return { error: "Sessione scaduta: accedi di nuovo." } as const;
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
  if (!movement || !movement.flight) return { error: "Volo non trovato o non più pianificato." } as const;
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
    if (ctx.error !== undefined) return { ok: false, error: ctx.error };
    if (!TIME_KINDS.includes(kind)) return { ok: false, error: "Voce non valida." };
    const data = await toAcarsData(ctx.session);
    const now = new Date();
    let at = now;
    if (mode === "typed") {
      // Istante precedente della catena (la voce corrente esclusa) per gestire la mezzanotte.
      const idx = TIME_KINDS.indexOf(kind);
      const prevIso = TIME_KINDS.slice(0, idx).map((k) => data[k]).filter(Boolean).pop() ?? null;
      const r = resolveTypedTime(String(hhmm ?? ""), ctx.movement.date, prevIso ? new Date(prevIso) : null, now);
      if (!r.ok) return { ok: false, error: r.error };
      at = r.at;
    }
    const next = { ...data, [kind]: at.toISOString() };
    const check = checkTimes(next);
    if (check.errors.length > 0) return { ok: false, error: check.errors[0] };
    return { ok: true, data: await saveSession(ctx, { [kind]: at }) };
  } catch {
    return { ok: false, error: FAIL_MSG };
  }
}

export async function clearTime(movementId: string, kind: TimeKind): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error };
    if (!TIME_KINDS.includes(kind)) return { ok: false, error: "Voce non valida." };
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

/** Salva carburante e orametro (correggibili sempre). `start: true` = «Prosegui / Avvia volo». */
export async function saveValues(movementId: string, patch: ValuesPatch, start = false): Promise<StateResult> {
  try {
    const ctx = await loadContext(movementId);
    if (ctx.error !== undefined) return { ok: false, error: ctx.error };
    const data = await toAcarsData(ctx.session);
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
        throw new Error(`${label}: valore non valido.`);
      }
      if (hangar && !aircraft) throw new Error("Il carburante in hangar riguarda solo gli aerei di società.");
      if (aircraft) {
        const limit = hangar ? tanksLimit(aircraft.hangarCapacityLiters) : aircraftLimit(aircraft.tankCapacityLiters);
        if (v > limit) throw new Error(`${label}: il valore massimo è ${limit}.`);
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
      if (m === null) throw new Error(`${label}: ore intere e minuti da 0 a 59.`);
      update[key] = m;
    };
    hobbs("hobbsStartMinutes", patch.hobbsStart, "Orametro di partenza");
    hobbs("hobbsEndMinutes", patch.hobbsEnd, "Orametro di arrivo");
    const hs = "hobbsStartMinutes" in update ? (update.hobbsStartMinutes as number | null) : data.hobbsStartMinutes;
    const he = "hobbsEndMinutes" in update ? (update.hobbsEndMinutes as number | null) : data.hobbsEndMinutes;
    if (hs !== null && he !== null && he <= hs) {
      throw new Error("L'orametro di arrivo deve essere maggiore di quello di partenza.");
    }

    if (start) {
      const fuelStart = "fuelStartLiters" in update ? update.fuelStartLiters : data.fuelStartLiters;
      if (fuelStart === null || fuelStart === undefined) throw new Error("Il carburante a bordo alla partenza è obbligatorio.");
      if (!data.startedAt) update.startedAt = new Date();
    }
    return { ok: true, data: await saveSession(ctx, update) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : FAIL_MSG };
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
      return {
        ok: true,
        data: await saveSession(ctx, {}),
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
    if (aircraft && total > aircraftLimit(aircraft.tankCapacityLiters)) {
      return { ok: false, error: `Rifornimento: il totale supera il massimo di ${aircraftLimit(aircraft.tankCapacityLiters)} L.` };
    }
    const next = await saveSession(ctx, {
      enRouteLiters: total,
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
    const timesData: { engineOn?: Date; takeoffAt?: Date; landingAt?: Date; engineOff?: Date } = {};
    if (data.engineOn) timesData.engineOn = new Date(data.engineOn);
    if (data.takeoffAt) timesData.takeoffAt = new Date(data.takeoffAt);
    if (data.landingAt) timesData.landingAt = new Date(data.landingAt);
    if (data.engineOff) timesData.engineOff = new Date(data.engineOff);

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
      fuelStartLiters: data.fuelStartLiters,
      fuelEnRouteLiters: isWorkshop ? null : data.enRouteLiters,
      fuelEndLiters: data.fuelEndLiters,
      fuelHangarLiters: aircraft ? data.fuelHangarEndLiters : null,
    };
    if (aircraft) validateFuelLimits(aircraft, fuelInput);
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
      enRouteLiters: fuelInput.fuelEnRouteLiters,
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
            liters: fuelInput.fuelEnRouteLiters ?? 0,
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
