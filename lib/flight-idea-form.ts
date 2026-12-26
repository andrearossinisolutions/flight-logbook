// Passaggio tra il form del volo e un volo «Prossimamente». Modulo puro (nessun import server).

export type IdeaFormData = {
  routeMode: "SINGLE" | "DOUBLE";
  manualHours: string;
  manualMinutes: string;
  warmupMinutes: string;
  overflightPlaces: string;
  aircraftRegistration: string;
  aircraftType: string;
  passengerName: string;
  instructorName: string;
  instructorMinutes: string;
};

const splitList = (value: string | null | undefined) =>
  value?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];

export function hasLandingStop(stops: string[], overflightPlaces: string) {
  const overflights = splitList(overflightPlaces).map((s) => s.toUpperCase());
  return stops.some((s) => !overflights.includes(s.toUpperCase()));
}

/**
 * Durate usate dalla valutazione meteo.
 * A/R: andata = ritorno = volo + riscaldamento. Singola: solo andata, cioè la durata totale
 * più la sosta quando c'è un atterraggio intermedio.
 */
export function computeIdeaDurations(args: {
  routeMode: "SINGLE" | "DOUBLE";
  manualHours: number;
  manualMinutes: number;
  warmupMinutes: number;
  landingStop: boolean;
  stopMinutes: number;
}) {
  const leg = args.manualHours * 60 + args.manualMinutes + args.warmupMinutes;
  if (args.routeMode === "DOUBLE") {
    return { outboundMinutes: leg, returnMinutes: leg };
  }
  return { outboundMinutes: args.landingStop ? leg + args.stopMinutes : leg, returnMinutes: 0 };
}

type IdeaForPrefill = {
  takeoffPlace: string;
  arrivalPlace: string;
  intermediatePlaces: string | null;
  outboundMinutes: number;
  returnMinutes: number;
  notes: string | null;
  formJson: string | null;
};

function parseFormJson(raw: string | null): IdeaFormData | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? (data as IdeaFormData) : null;
  } catch {
    return null;
  }
}

/** Valori del form per riaprire o programmare un volo «Prossimamente». */
export function ideaFormValues(idea: IdeaForPrefill) {
  const saved = parseFormJson(idea.formJson);
  const stops = splitList(idea.intermediatePlaces);
  const base = { inputMode: "MANUAL" as const, takeoffPlace: idea.takeoffPlace, notes: idea.notes ?? "" };

  if (saved) {
    return {
      ...base,
      ...saved,
      arrivalPlace: idea.arrivalPlace,
      intermediatePlaces: stops.join(","),
    };
  }

  // Voli salvati senza i campi del form: durata totale con riscaldamento 0 (già incluso).
  const roundTrip = idea.returnMinutes > 0;
  const total = idea.outboundMinutes + idea.returnMinutes;
  return {
    ...base,
    routeMode: "SINGLE" as const,
    arrivalPlace: roundTrip ? idea.takeoffPlace : idea.arrivalPlace,
    intermediatePlaces: (roundTrip ? [...stops, idea.arrivalPlace] : stops).join(","),
    manualHours: String(Math.floor(total / 60)),
    manualMinutes: String(total % 60),
    warmupMinutes: "0",
  };
}
