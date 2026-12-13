const COMPASS_POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

/** Direzione (8 settori da 45 gradi centrati sui punti cardinali) dal punto di partenza verso la destinazione. */
export function compassDirection(fromLat: number, fromLon: number, toLat: number, toLon: number): string {
  const rad = Math.PI / 180;
  const phi1 = fromLat * rad;
  const phi2 = toLat * rad;
  const dLon = (toLon - fromLon) * rad;
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  const bearing = ((Math.atan2(y, x) / rad) + 360) % 360;
  return COMPASS_POINTS[Math.floor(((bearing + 22.5) % 360) / 45)];
}
