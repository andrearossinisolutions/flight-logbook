// Rischio ghiaccio al carburatore da temperatura e dewpoint (°C).
// Poligoni calibrati a occhio sul diagramma "carb icing" (aria libera, al suolo).
// Coordinate [temperatura, dewpoint] in °C. Il lato superiore segue la saturazione
// (dewpoint = temperatura) con un piccolo margine (+1) perché i punti saturi
// non cadano sul bordo. Ritoccare qui per ricalibrare.
export type CarbIcingLevel = "low" | "light" | "light-serious" | "moderate" | "serious";

type Point = [number, number];

// Zone nidificate: dalla più interna (4) alla più esterna (1).
export const CARB_ICING_ZONES: Record<1 | 2 | 3 | 4, Point[]> = {
  1: [[-15, -14], [33, 34], [37, 20], [36, 14], [32, 9], [27, 1], [19.5, -5], [10, -10.5], [0, -15], [-9.7, -14.5]],
  2: [[-8.5, -7.5], [29, 30], [31.8, 18], [30.4, 12.5], [27.3, 7], [22.6, 2.7], [16.4, -0.4], [9, -2.8], [0.7, -5.3]],
  3: [[-3, -2], [24, 25], [24, 19], [22.6, 14], [20.5, 9], [17.4, 4.5], [13.2, 1.2], [7, -1], [0.7, -2]],
  4: [[-1, 0], [16, 17], [16, 10], [15, 6.5], [13.5, 3.7], [11, 1.5], [7, 0], [2, -1]],
};

export const CARB_ICING_DISCLAIMER =
  "Solo carburatore, indicativo; non copre il ghiaccio sulla cellula; condizioni al suolo.";

export interface CarbIcingRisk {
  level: CarbIcingLevel;
  label: string;
  cruise: string;
  descent: string;
  color: string;
  bg: string;
  border: string;
}

const RISKS: Record<CarbIcingLevel, Omit<CarbIcingRisk, "level">> = {
  low: { label: "Rischio basso nel grafico", cruise: "Basso", descent: "Basso", color: "#166534", bg: "#dcfce7", border: "1px solid #bbf7d0" },
  light: { label: "Leggero", cruise: "Leggero", descent: "Leggero", color: "#9a3412", bg: "#ffedd5", border: "1px solid #fed7aa" },
  "light-serious": { label: "Leggero (crociera) / Serio (discesa)", cruise: "Leggero", descent: "Serio", color: "#9a3412", bg: "#ffedd5", border: "1px solid #fdba74" },
  moderate: { label: "Moderato", cruise: "Moderato", descent: "Serio", color: "#854d0e", bg: "#fef9c3", border: "1px solid #fde68a" },
  serious: { label: "Serio", cruise: "Serio", descent: "Serio", color: "#991b1b", bg: "#fee2e2", border: "1px solid #fecaca" },
};

function inPolygon(p: Point, poly: Point[]): boolean {
  const [x, y] = p;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** null se i dati mancano o sono incoerenti (dewpoint > temperatura + 0.5). */
export function carbIcingRisk(tempC: number | null | undefined, dewpointC: number | null | undefined): CarbIcingRisk | null {
  if (typeof tempC !== "number" || typeof dewpointC !== "number" || !Number.isFinite(tempC) || !Number.isFinite(dewpointC)) return null;
  if (dewpointC > tempC + 0.5) return null;
  const p: Point = [tempC, Math.min(dewpointC, tempC)];
  let level: CarbIcingLevel = "low";
  if (inPolygon(p, CARB_ICING_ZONES[4])) level = "serious";
  else if (inPolygon(p, CARB_ICING_ZONES[3])) level = "moderate";
  else if (inPolygon(p, CARB_ICING_ZONES[2])) level = "light-serious";
  else if (inPolygon(p, CARB_ICING_ZONES[1])) level = "light";
  return { level, ...RISKS[level] };
}

const ORDER: Record<CarbIcingLevel, number> = { low: 0, light: 1, "light-serious": 2, moderate: 3, serious: 4 };
/** Gravità numerica per confrontare i rischi. */
export function carbIcingSeverity(r: CarbIcingRisk): number {
  return ORDER[r.level];
}

export type CarbIcingPeriod = { level: CarbIcingLevel | "nd"; start: string; end: string; cruise: string; descent: string };

const MARKERS: Record<CarbIcingLevel | "nd", string> = { low: "🟢", light: "🟡", "light-serious": "🟠", moderate: "🟠", serious: "🔴", nd: "⚪" };
export function carbIcingMarker(level: CarbIcingLevel | "nd"): string {
  return MARKERS[level];
}
