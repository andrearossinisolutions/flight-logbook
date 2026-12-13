import { FlightInputMode } from "@prisma/client";
import { MAX_TECHNICAL_LITERS, parseNonNegative } from "@/lib/fuel";
import { formatDateTimeInput, parseRomeDateTime } from "@/lib/utils";

export type FlightFormValues = {
  date: string;
  isDraft: boolean;
  inputMode: "HOBBS" | "MANUAL";
  routeMode: "SINGLE" | "DOUBLE";
  aircraftRegistration: string;
  aircraftType: string;
  takeoffPlace: string;
  arrivalPlace: string;
  intermediatePlaces: string;
  overflightPlaces: string;
  // JSON: array di stringhe datetime-local (ora di Roma, "" = non impostato), allineato alle tappe non vuote
  intermediateTimes: string;
  engineOn: string;
  engineOff: string;
  takeoffAt: string;
  landingAt: string;
  passengerName: string;
  instructorName: string;
  instructorMinutes: string;
  hobbsStartHours: string;
  hobbsStartMinutes: string;
  hobbsEndHours: string;
  hobbsEndMinutes: string;
  manualHours: string;
  manualMinutes: string;
  warmupMinutes: string;
  rentalRateApplied: string;
  instructorRateApplied: string;
  notes: string;
  fuelStartLiters: string;
  fuelEnRouteLiters: string;
  fuelEndLiters: string;
  fuelHangarLiters: string;
  isWorkshop: boolean;
};

function toInt(value: FormDataEntryValue | null, fallback = 0) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.trunc(parsed);
}

function toFloat(value: FormDataEntryValue | null, fallback = 0) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

export function splitMinutes(totalMinutes: number | null | undefined) {
  const safe = Math.max(0, totalMinutes ?? 0);
  return {
    hours: Math.floor(safe / 60),
    minutes: safe % 60,
  };
}

function parseOptionalDateTime(value: FormDataEntryValue | null, label: string) {
  const raw = String(value ?? "").trim();

  if (!raw) {
    return null;
  }

  const parsed = parseRomeDateTime(raw);

  if (!parsed || Number.isNaN(parsed.getTime())) {
    throw new Error(`${label} non valida.`);
  }

  return parsed;
}

// Orari pianificati di ripartenza dalle tappe di atterraggio (solo voli in bozza).
// Ritorna un JSON di ISO UTC / null allineato alle tappe non vuote, oppure null se non ce ne sono.
function parseIntermediateTimes(args: {
  raw: string;
  isDraft: boolean;
  intermediatePlaces: string;
  overflightPlaces: string;
  flightDate: Date;
}) {
  if (!args.isDraft || !args.raw.trim() || !args.intermediatePlaces) return null;

  let list: unknown;
  try {
    list = JSON.parse(args.raw);
  } catch {
    return null;
  }

  const names = args.intermediatePlaces.split(",").map((s) => s.trim()).filter(Boolean);
  if (!Array.isArray(list) || list.length !== names.length) return null;

  const times: (Date | null)[] = list.map((v, i) => {
    if (typeof v !== "string" || !v.trim()) return null;
    const d = parseRomeDateTime(v);
    if (!d || Number.isNaN(d.getTime())) {
      throw new Error(`L'orario pianificato della tappa ${names[i]} non è valido.`);
    }
    return d;
  });

  let previous = args.flightDate;
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    if (!t) continue;
    if (t.getTime() <= previous.getTime()) {
      throw new Error(
        `Tappa ${i + 1} (${names[i]}): l'orario deve essere successivo alla partenza e alla tappa precedente.`
      );
    }
    previous = t;
  }

  if (times.every((t) => t === null)) return null;
  return JSON.stringify(times.map((t) => (t ? t.toISOString() : null)));
}

export function parseFlightFormData(formData: FormData) {
  const dateRaw = String(formData.get("date") ?? "");
  const notesRaw = String(formData.get("notes") ?? "").trim();

  const aircraftRegistration =
    String(formData.get("aircraftRegistration") ?? "I-4150").trim() || "I-4150";
  const aircraftType =
    String(formData.get("aircraftType") ?? "P92").trim() || "P92";
  const takeoffPlaceRaw = String(formData.get("takeoffPlace") ?? "").trim();
  const arrivalPlaceRaw = String(formData.get("arrivalPlace") ?? "").trim();
  const intermediatePlacesRaw = String(formData.get("intermediatePlaces") ?? "").trim();
  const overflightPlacesRaw = String(formData.get("overflightPlaces") ?? "").trim();
  const engineOn = parseOptionalDateTime(
    formData.get("engineOn"),
    "L'ora motore acceso"
  );
  const engineOff = parseOptionalDateTime(
    formData.get("engineOff"),
    "L'ora motore spento"
  );

  const takeoffAt = parseOptionalDateTime(formData.get("takeoffAt"), "L'ora di decollo");
  const landingAt = parseOptionalDateTime(formData.get("landingAt"), "L'ora di atterraggio");

  const inputModeRaw = String(formData.get("inputMode") ?? FlightInputMode.MANUAL);
  const inputMode: FlightInputMode =
    inputModeRaw === FlightInputMode.HOBBS
      ? FlightInputMode.HOBBS
      : FlightInputMode.MANUAL;

  const routeModeRaw = String(formData.get("routeMode") ?? "SINGLE");
  const routeMode = routeModeRaw === "DOUBLE" ? "DOUBLE" : "SINGLE";

  const passengerNameRaw = String(formData.get("passengerName") ?? "").trim();
  const instructorNameRaw = String(formData.get("instructorName") ?? "").trim();
  const instructorMinutes = toInt(formData.get("instructorMinutes"));

  const rentalRateApplied = toFloat(formData.get("rentalRateApplied"));
  const instructorRateApplied = toFloat(formData.get("instructorRateApplied"));

  const isDraft = formData.get("insertMode") === "FUTURE";
  // Volo officina: checkbox del form (la validità con l'aereo di società si controlla in saveFlight)
  const isWorkshop = formData.get("isWorkshop") === "on";

  if (!dateRaw) {
    throw new Error("La data è obbligatoria.");
  }

  if (rentalRateApplied < 0 || instructorRateApplied < 0) {
    throw new Error("Le tariffe non possono essere negative.");
  }

  if (engineOn && engineOff && engineOff < engineOn) {
    throw new Error(
      "L'ora motore spento deve essere successiva a quella motore acceso."
    );
  }

  if (takeoffAt && landingAt && landingAt < takeoffAt) {
    throw new Error("L'ora di atterraggio deve essere successiva a quella di decollo.");
  }

  const warmupMinutes = toInt(formData.get("warmupMinutes"));

  const manualHours = toInt(formData.get("manualHours"));
  const manualMinutes = toInt(formData.get("manualMinutes"));

  const hobbsStartHours = toInt(formData.get("hobbsStartHours"));
  const hobbsStartMinutesOnly = toInt(formData.get("hobbsStartMinutes"));
  const hobbsEndHours = toInt(formData.get("hobbsEndHours"));
  const hobbsEndMinutesOnly = toInt(formData.get("hobbsEndMinutes"));

  let durationMinutes = 0;
  let hobbsStartMinutes: number | null = null;
  let hobbsEndMinutes: number | null = null;

  if (inputMode === FlightInputMode.HOBBS) {
    if (hobbsStartMinutesOnly < 0 || hobbsStartMinutesOnly > 59) {
      throw new Error("I minuti dell'orametro di partenza devono essere tra 0 e 59.");
    }

    if (hobbsEndMinutesOnly < 0 || hobbsEndMinutesOnly > 59) {
      throw new Error("I minuti dell'orametro di arrivo devono essere tra 0 e 59.");
    }

    hobbsStartMinutes = hobbsStartHours * 60 + hobbsStartMinutesOnly;
    hobbsEndMinutes = hobbsEndHours * 60 + hobbsEndMinutesOnly;

    if (hobbsEndMinutes < hobbsStartMinutes) {
      throw new Error("L'orametro di arrivo deve essere maggiore o uguale a quello di partenza.");
    }

    durationMinutes = hobbsEndMinutes - hobbsStartMinutes;
  } else {
    if (manualMinutes < 0 || manualMinutes > 59) {
      throw new Error("I minuti manuali devono essere tra 0 e 59.");
    }

    durationMinutes = (warmupMinutes + manualHours * 60 + manualMinutes) * (routeMode === "SINGLE" ? 1 : 2);
    hobbsStartMinutes = null;
    hobbsEndMinutes = null;
  }

  if (durationMinutes <= 0) {
    throw new Error("La durata del volo deve essere maggiore di zero.");
  }

  if (instructorMinutes < 0 || instructorMinutes > durationMinutes) {
    throw new Error("I minuti istruttore devono essere compresi tra 0 e la durata del volo.");
  }

  const rentalCost = (durationMinutes / 60) * rentalRateApplied;
  const instructorCost = (instructorMinutes / 60) * instructorRateApplied;
  const totalCost = rentalCost + instructorCost;
  const movementAmount = -totalCost;

  // Litri di carburante: solo per voli passati (bozza = null), interi, vuoto = null.
  // Il massimo specifico dell'aereo di società si applica in saveFlight.
  const fuelOpts = { max: MAX_TECHNICAL_LITERS, decimals: 0 };
  const fuelStartLiters = isDraft ? null : parseNonNegative(formData.get("fuelStartLiters"), "Carburante alla partenza", fuelOpts);
  const fuelEnRouteLiters = isDraft ? null : parseNonNegative(formData.get("fuelEnRouteLiters"), "Rifornimento in rotta", fuelOpts);
  const fuelEndLiters = isDraft ? null : parseNonNegative(formData.get("fuelEndLiters"), "Carburante all'arrivo", fuelOpts);
  const fuelHangarLiters = isDraft ? null : parseNonNegative(formData.get("fuelHangarLiters"), "Carburante in hangar", fuelOpts);

  const parsedDate = parseRomeDateTime(dateRaw);
  if (!parsedDate) {
    throw new Error("Data volo non valida.");
  }

  const intermediateTimes = parseIntermediateTimes({
    raw: String(formData.get("intermediateTimes") ?? ""),
    isDraft,
    intermediatePlaces: intermediatePlacesRaw,
    overflightPlaces: overflightPlacesRaw,
    flightDate: parsedDate,
  });

  return {
    date: parsedDate,
    notes: notesRaw || null,
    aircraftRegistration,
    aircraftType,
    takeoffPlace: takeoffPlaceRaw || null,
    arrivalPlace: arrivalPlaceRaw || null,
    intermediatePlaces: intermediatePlacesRaw || null,
    overflightPlaces: intermediatePlacesRaw ? overflightPlacesRaw || null : null,
    intermediateTimes,
    engineOn,
    engineOff,
    takeoffAt,
    landingAt,
    inputMode,
    durationMinutes,
    hobbsStartMinutes,
    hobbsEndMinutes,
    isDraft,
    passengerName: passengerNameRaw || null,
    instructorName: instructorNameRaw || null,
    instructorMinutes,
    rentalRateApplied,
    instructorRateApplied,
    rentalCost,
    instructorCost,
    totalCost,
    movementAmount,
    fuelStartLiters,
    fuelEnRouteLiters,
    fuelEndLiters,
    fuelHangarLiters,
    isWorkshop,
  };
}

export function buildFlightInitialValues(args: {
  movementDate: Date;
  notes: string | null;
  isDraft: boolean;
  flight: {
    inputMode: FlightInputMode;
    aircraftRegistration: string | null;
    aircraftType: string | null;
    takeoffPlace: string | null;
    arrivalPlace: string | null;
    intermediatePlaces?: string | null;
    overflightPlaces?: string | null;
    intermediateTimes?: string | null;
    engineOn: Date | null;
    engineOff: Date | null;
    takeoffAt?: Date | null;
    landingAt?: Date | null;
    passengerName: string | null;
    instructorName: string | null;
    instructorMinutes: number | null;
    warmupMinutes: number | null;
    durationMinutes: number;
    hobbsStartMinutes: number | null;
    hobbsEndMinutes: number | null;
    rentalRateApplied: number | string;
    instructorRateApplied: number | string;
    fuelStartLiters?: number | null;
    fuelEnRouteLiters?: number | null;
    fuelEndLiters?: number | null;
    fuelHangarLiters?: number | null;
    isWorkshop?: boolean | null;
  };
}): Partial<FlightFormValues> {
  const { movementDate, notes, isDraft, flight } = args;

  const manualPrefill = splitMinutes(flight.durationMinutes);
  const hobbsStartPrefill = splitMinutes(flight.hobbsStartMinutes);
  const hobbsEndPrefill = splitMinutes(flight.hobbsEndMinutes);

  return {
    date: formatDateTimeInput(movementDate),
    isDraft: isDraft,
    inputMode: flight.inputMode === FlightInputMode.HOBBS ? "HOBBS" : "MANUAL",
    routeMode: "SINGLE",
    aircraftRegistration: flight.aircraftRegistration ?? "I-4150",
    aircraftType: flight.aircraftType ?? "P92",
    takeoffPlace: flight.takeoffPlace ?? "",
    arrivalPlace: flight.arrivalPlace ?? "",
    intermediatePlaces: flight.intermediatePlaces ?? "",
    overflightPlaces: flight.overflightPlaces ?? "",
    intermediateTimes: (() => {
      if (!flight.intermediateTimes) return "";
      try {
        const list = JSON.parse(flight.intermediateTimes);
        if (!Array.isArray(list)) return "";
        return JSON.stringify(
          list.map((v) => (typeof v === "string" ? formatDateTimeInput(v) : ""))
        );
      } catch {
        return "";
      }
    })(),
    engineOn: formatDateTimeInput(flight.engineOn),
    engineOff: formatDateTimeInput(flight.engineOff),
    takeoffAt: formatDateTimeInput(flight.takeoffAt ?? null),
    landingAt: formatDateTimeInput(flight.landingAt ?? null),
    passengerName: flight.passengerName ?? "",
    instructorName: flight.instructorName ?? "",
    instructorMinutes: String(flight.instructorMinutes ?? 0),
    hobbsStartHours: String(hobbsStartPrefill.hours),
    hobbsStartMinutes: String(hobbsStartPrefill.minutes),
    hobbsEndHours: String(hobbsEndPrefill.hours),
    hobbsEndMinutes: String(hobbsEndPrefill.minutes),
    manualHours: String(manualPrefill.hours),
    manualMinutes: String(manualPrefill.minutes),
    warmupMinutes: String(flight.warmupMinutes ?? 0),
    rentalRateApplied: String(Number(flight.rentalRateApplied)),
    instructorRateApplied: String(Number(flight.instructorRateApplied)),
    notes: notes ?? "",
    fuelStartLiters: flight.fuelStartLiters != null ? String(flight.fuelStartLiters) : "",
    fuelEnRouteLiters: flight.fuelEnRouteLiters != null ? String(flight.fuelEnRouteLiters) : "",
    fuelEndLiters: flight.fuelEndLiters != null ? String(flight.fuelEndLiters) : "",
    fuelHangarLiters: flight.fuelHangarLiters != null ? String(flight.fuelHangarLiters) : "",
    isWorkshop: !!flight.isWorkshop,
  };
}
