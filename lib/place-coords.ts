import { getCoordinatesFromName, ITALIAN_AIRPORTS, PLACE_TO_METAR } from "@/lib/weather";

export async function resolveCoords(
  name: string,
  customLocations: Array<{ name: string; lat: number; lon: number }>,
  timeoutMs?: number
): Promise<{ lat: number; lon: number } | null> {
  const cleanName = name.trim().toUpperCase();
  if (!cleanName) return null;

  const custom = customLocations.find((loc) => loc.name === cleanName);
  if (custom) {
    return { lat: custom.lat, lon: custom.lon };
  }

  if (ITALIAN_AIRPORTS[cleanName]) {
    return { lat: ITALIAN_AIRPORTS[cleanName].lat, lon: ITALIAN_AIRPORTS[cleanName].lon };
  }

  const geo = await getCoordinatesFromName(name, timeoutMs);
  if (geo) {
    return { lat: geo.lat, lon: geo.lon };
  }

  const lowerName = name.trim().toLowerCase();
  const mappedIcao = PLACE_TO_METAR[lowerName];
  if (mappedIcao && ITALIAN_AIRPORTS[mappedIcao]) {
    return { lat: ITALIAN_AIRPORTS[mappedIcao].lat, lon: ITALIAN_AIRPORTS[mappedIcao].lon };
  }

  return null;
}
