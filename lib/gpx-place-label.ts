import { haversineMeters } from "@/lib/gpx";

export const PLACE_LABEL_RADIUS_M = 5000;

export interface PlaceCandidate {
  name: string;
  lat: number;
  lon: number;
  /** Priorità: "flight" = luoghi del volo stesso (partenza, tappe, destinazione), "known" = altri luoghi noti. */
  source: "flight" | "known";
}

/**
 * Nome del luogo più vicino a una coordinata, entro il raggio. Prima si guardano i luoghi del
 * volo (anche se un po' più lontani di uno generico, purché nel raggio), poi gli altri luoghi noti.
 * Funzione pura: nessuna rete. null se nulla è abbastanza vicino.
 */
export function nameForCoord(
  lat: number,
  lon: number,
  candidates: PlaceCandidate[],
  radiusM: number = PLACE_LABEL_RADIUS_M,
): string | null {
  for (const source of ["flight", "known"] as const) {
    let best: string | null = null;
    let bestDist = Infinity;
    for (const c of candidates) {
      if (c.source !== source) continue;
      const d = haversineMeters(lat, lon, c.lat, c.lon);
      if (d <= radiusM && d < bestDist) {
        bestDist = d;
        best = c.name;
      }
    }
    if (best) return best;
  }
  return null;
}

/** Ripiego: coordinate abbreviate, es. "45.12N 8.95E". */
export function formatCoordLabel(lat: number, lon: number): string {
  return `${Math.abs(lat).toFixed(2)}${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(2)}${lon >= 0 ? "E" : "W"}`;
}
