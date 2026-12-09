import {
  aircraftLimit,
  companyFlightCost,
  tanksLimit,
  type FlightFuelLiters,
} from "@/lib/fuel";

// Calcoli di un volo (limiti carburante, costi di società, eleggibilità della spesa di rifornimento).
// Estratti da saveFlight (logbook) per essere condivisi con la conferma del volo dall'ACARS: stessa logica, una sola fonte.

export type CompanyAircraftCostInfo = {
  hourlyFuelCost: number;
  hourlyMaintCost: number;
  hourlyEngineFund: number;
  tankCapacityLiters: number;
  hangarCapacityLiters: number;
  disableSharedFund: boolean;
};

export type FlightFuelInput = {
  fuelStartLiters: number | null;
  fuelEnRouteLiters: number | null;
  fuelEndLiters: number | null;
  fuelHangarLiters: number | null;
};

/** Lancia un errore se un valore supera i limiti dell'aereo di società (serbatoio e taniche). */
export function validateFuelLimits(
  aircraft: Pick<CompanyAircraftCostInfo, "tankCapacityLiters" | "hangarCapacityLiters">,
  fuel: FlightFuelInput
) {
  const limit = aircraftLimit(aircraft.tankCapacityLiters);
  const labels: Array<[number | null, string]> = [
    [fuel.fuelStartLiters, "Carburante alla partenza"],
    [fuel.fuelEnRouteLiters, "Rifornimento in rotta"],
    [fuel.fuelEndLiters, "Carburante all'arrivo"],
  ];
  for (const [value, label] of labels) {
    if (value !== null && value > limit) {
      throw new Error(`${label}: il valore massimo è ${limit}.`);
    }
  }
  const hangarLimit = tanksLimit(aircraft.hangarCapacityLiters);
  if (fuel.fuelHangarLiters !== null && fuel.fuelHangarLiters > hangarLimit) {
    throw new Error(`Carburante in hangar: il valore massimo è ${hangarLimit}.`);
  }
}

/** Rifornimento in rotta come transazione della società: solo cassa comune disattivata, volo passato, litri > 0. */
export function isFuelExpenseEligible(args: {
  isWorkshop: boolean;
  isCompanyAircraft: boolean;
  disableSharedFund: boolean;
  isDraft: boolean;
  enRouteLiters: number | null;
}): boolean {
  return (
    !args.isWorkshop &&
    args.isCompanyAircraft &&
    args.disableSharedFund &&
    !args.isDraft &&
    (args.enRouteLiters ?? 0) > 0
  );
}

/** Costo di un volo: officina, aereo non di società o senza dati reali = costi da form; altrimenti ricalcolo con la funzione condivisa. */
export function computeCompanyCosts(args: {
  isWorkshop: boolean;
  aircraft: CompanyAircraftCostInfo | undefined;
  hasRealFuel: boolean;
  fuelPriceApplied: number | null;
  fuel: FlightFuelLiters;
  durationMinutes: number;
  instructorCost: number;
  formRentalCost: number;
  formTotalCost: number;
}): { rentalCost: number; totalCost: number } {
  // Volo officina: costo a carico di tutti i soci, a 0 per il pilota (resta solo l'istruttore)
  if (args.isWorkshop) {
    return { rentalCost: 0, totalCost: args.instructorCost };
  }
  // Con dati reali validi e prezzo salvato il costo del volo si ricalcola con la funzione condivisa;
  // altrimenti resta il calcolo a ore di sempre.
  if (!args.aircraft || !args.hasRealFuel || !(args.fuelPriceApplied && args.fuelPriceApplied > 0)) {
    return { rentalCost: args.formRentalCost, totalCost: args.formTotalCost };
  }
  const rentalCost = companyFlightCost({
    durationMinutes: args.durationMinutes,
    hourlyFuelCost: args.aircraft.hourlyFuelCost,
    hourlyMaintCost: args.aircraft.hourlyMaintCost,
    hourlyEngineFund: args.aircraft.hourlyEngineFund,
    fuel: args.fuel,
    fuelPrice: args.fuelPriceApplied,
    excludeFuel: args.aircraft.disableSharedFund,
  });
  return { rentalCost, totalCost: rentalCost + args.instructorCost };
}
