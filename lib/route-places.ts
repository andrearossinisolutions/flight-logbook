// Luoghi della rotta: partenza, tappe, arrivo. Con le tappe si tolgono i doppioni consecutivi.
export function routePlaces(
  flight: { takeoffPlace: string | null; arrivalPlace: string | null; intermediatePlaces: string | null } | null | undefined
): string[] {
  const stops = flight?.intermediatePlaces?.split(",").map((p) => p.trim()).filter(Boolean) ?? [];
  if (stops.length === 0) {
    return [flight?.takeoffPlace, flight?.arrivalPlace].filter((p): p is string => !!p);
  }

  return [flight?.takeoffPlace?.trim(), ...stops, flight?.arrivalPlace?.trim()]
    .filter((p): p is string => !!p)
    .filter((p, i, all) => i === 0 || p.toUpperCase() !== all[i - 1].toUpperCase());
}
