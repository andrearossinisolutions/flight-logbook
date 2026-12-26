// Valutazione meteo di un volo «Prossimamente». Modulo puro (nessun import).
// Le indicazioni sono solo orientative: non sono un go/no-go.

/** Soglie in un unico punto. Vento e raffiche in nodi, visibilità in metri, nubi in % e piedi. */
export const IDEA_THRESHOLDS = {
  wind: { green: 12, yellow: 18 },
  gust: { green: 15, yellow: 22 },
  visibilityM: { green: 8000, yellow: 5000 },
  lowCloud: { ignorePct: 10, greenPct: 30, overcastPct: 85, greenBaseFt: 3000, redBaseFt: 1500 },
  precip: { maxDryMm: 0.1, greenProb: 30, yellowProb: 60 },
  /** piedi di base nubi stimata per ogni °C di spread temperatura/rugiada */
  ftPerSpreadDegree: 400,
  departureStepMinutes: 30,
} as const;

export type IdeaColor = "GREEN" | "YELLOW" | "UNKNOWN" | "RED";
const RANK: Record<IdeaColor, number> = { GREEN: 0, YELLOW: 1, UNKNOWN: 2, RED: 3 };

export type HourSample = {
  windKt: number | null;
  gustKt: number | null;
  visibilityM: number | null;
  precipMm: number | null;
  precipProb: number | null;
  weatherCode: number | null;
  lowCloudPct: number | null;
  tempC: number | null;
  dewpointC: number | null;
};

export type PointForecast = {
  name: string;
  /** chiave "YYYY-MM-DDTHH" (ora di Roma) */
  hours: Record<string, HourSample>;
  /** chiave "YYYY-MM-DD"; minuti dalla mezzanotte */
  sun: Record<string, { sunrise: number; sunset: number }>;
};

export type IdeaPlan = {
  outboundMinutes: number;
  returnMinutes: number;
  stopMinutes: number;
  dayPart: string;
};

export type DayResult = {
  date: string;
  color: IdeaColor;
  /** intervalli di partenza (minuti dalla mezzanotte) con il colore del giorno */
  windows: Array<{ from: number; to: number }>;
  reasons: string[];
};

type Verdict = { color: IdeaColor; reasons: string[] };

function worst(a: IdeaColor, b: IdeaColor): IdeaColor {
  return RANK[a] >= RANK[b] ? a : b;
}

export function evaluateSample(s: HourSample | undefined): Verdict {
  if (!s) return { color: "UNKNOWN", reasons: ["dati meteo mancanti"] };
  const t = IDEA_THRESHOLDS;
  let color: IdeaColor = "GREEN";
  const reasons: string[] = [];
  const add = (c: IdeaColor, reason: string) => {
    color = worst(color, c);
    reasons.push(reason);
  };

  if (s.windKt == null) add("UNKNOWN", "vento non disponibile");
  else if (s.windKt > t.wind.yellow) add("RED", "vento forte");
  else if (s.windKt > t.wind.green) add("YELLOW", "vento moderato");

  if (s.gustKt == null) add("UNKNOWN", "raffiche non disponibili");
  else if (s.gustKt > t.gust.yellow) add("RED", "raffiche forti");
  else if (s.gustKt > t.gust.green) add("YELLOW", "raffiche");

  if (s.visibilityM == null) add("UNKNOWN", "visibilità non disponibile");
  else if (s.visibilityM < t.visibilityM.yellow) add("RED", "visibilità scarsa");
  else if (s.visibilityM < t.visibilityM.green) add("YELLOW", "visibilità ridotta");

  if (s.weatherCode != null && s.weatherCode >= 95) add("RED", "temporali");
  else if (s.weatherCode === 45 || s.weatherCode === 48) add("RED", "nebbia");

  if (s.precipMm == null || s.precipProb == null || s.weatherCode == null) add("UNKNOWN", "precipitazioni non disponibili");
  if ((s.precipMm != null && s.precipMm > t.precip.maxDryMm) || (s.precipProb != null && s.precipProb > t.precip.yellowProb)) {
    add("RED", "precipitazioni");
  } else if (
    (s.precipProb != null && s.precipProb >= t.precip.greenProb) ||
    (s.weatherCode != null && s.weatherCode >= 51 && s.weatherCode < 95)
  ) {
    add("YELLOW", "possibili precipitazioni");
  }

  // Nubi basse: la base è stimata dallo spread e conta solo se ci sono nubi.
  const c = t.lowCloud;
  if (s.lowCloudPct == null) {
    add("UNKNOWN", "nubi non disponibili");
  } else if (s.lowCloudPct > c.ignorePct) {
    const base = s.tempC != null && s.dewpointC != null ? Math.max(0, s.tempC - s.dewpointC) * t.ftPerSpreadDegree : null;
    if (s.lowCloudPct >= c.overcastPct) add("RED", "cielo quasi coperto da nubi basse");
    else if (base == null) add("UNKNOWN", "base nubi non stimabile");
    else if (base < c.redBaseFt) add("RED", "nubi basse (base stimata)");
    else if (s.lowCloudPct > c.greenPct || base < c.greenBaseFt) add("YELLOW", "nubi basse (base stimata)");
  }

  return { color, reasons };
}

const pad = (n: number) => String(n).padStart(2, "0");

export function formatMinutes(minutes: number) {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Giorno ISO (1 = lunedì ... 7 = domenica) di una data "YYYY-MM-DD". */
export function isoWeekday(dateKey: string) {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay() || 7;
}

export function addDays(dateKey: string, days: number) {
  const d = new Date(`${dateKey}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Giorni da domani a +7 rispetto a oggi, filtrati per giorni della settimana e scadenza. */
export function candidateDays(todayKey: string, weekdays: string, validUntilKey: string | null) {
  const wanted = new Set(weekdays.split(",").map(Number));
  return Array.from({ length: 7 }, (_, i) => addDays(todayKey, i + 1)).filter(
    (day) => wanted.has(isoWeekday(day)) && (!validUntilKey || day <= validUntilKey)
  );
}

// Meteo di un punto all'istante di passaggio: le due ore che lo racchiudono
// (le precipitazioni orarie si riferiscono all'ora precedente).
function evaluatePointAt(point: PointForecast, date: string, minute: number): Verdict {
  const hours = [...new Set([Math.floor(minute / 60), Math.ceil(minute / 60)])];
  let color: IdeaColor = "GREEN";
  const reasons: string[] = [];
  for (const hour of hours) {
    const verdict = evaluateSample(point.hours[`${date}T${pad(hour)}`]);
    color = worst(color, verdict.color);
    reasons.push(...verdict.reasons.map((r) => `${point.name}: ${r}`));
  }
  return { color, reasons };
}

function evaluateDeparture(plan: IdeaPlan, points: PointForecast[], date: string, departure: number): Verdict {
  const last = points.length - 1;
  const checks: Verdict[] = [];
  points.forEach((point, i) => {
    const fraction = last > 0 ? i / last : 0;
    checks.push(evaluatePointAt(point, date, Math.round(departure + plan.outboundMinutes * fraction)));
    if (plan.returnMinutes > 0) {
      const returnStart = departure + plan.outboundMinutes + plan.stopMinutes;
      checks.push(evaluatePointAt(point, date, Math.round(returnStart + plan.returnMinutes * (1 - fraction))));
    }
  });
  return {
    color: checks.reduce<IdeaColor>((acc, v) => worst(acc, v.color), "GREEN"),
    reasons: [...new Set(checks.flatMap((v) => v.reasons))],
  };
}

export function evaluateDay(plan: IdeaPlan, points: PointForecast[], date: string): DayResult {
  const suns = points.map((p) => p.sun[date]);
  if (points.length === 0 || suns.some((s) => !s)) {
    return { date, color: "UNKNOWN", windows: [], reasons: ["alba e tramonto non disponibili"] };
  }
  // Luce comune a tutti i punti della rotta.
  const sunrise = Math.max(...suns.map((s) => s.sunrise));
  const sunset = Math.min(...suns.map((s) => s.sunset));
  const total = plan.outboundMinutes + (plan.returnMinutes > 0 ? plan.stopMinutes + plan.returnMinutes : 0);
  const step = IDEA_THRESHOLDS.departureStepMinutes;

  const candidates: Array<Verdict & { departure: number }> = [];
  for (let departure = Math.ceil(sunrise / step) * step; departure + total <= sunset; departure += step) {
    if (plan.dayPart === "MORNING" && departure >= 12 * 60) continue;
    if (plan.dayPart === "AFTERNOON" && departure < 12 * 60) continue;
    candidates.push({ departure, ...evaluateDeparture(plan, points, date, departure) });
  }
  if (candidates.length === 0) {
    return { date, color: "RED", windows: [], reasons: ["il volo non ci sta nelle ore di luce"] };
  }

  const color = candidates.reduce<IdeaColor>((acc, v) => (RANK[v.color] < RANK[acc] ? v.color : acc), "RED");
  const best = candidates.filter((c) => c.color === color);
  const windows: Array<{ from: number; to: number }> = [];
  for (const { departure } of best) {
    const current = windows[windows.length - 1];
    if (current && departure - current.to === step) current.to = departure;
    else windows.push({ from: departure, to: departure });
  }
  const reasons = best.reduce((a, b) => (b.reasons.length < a.reasons.length ? b : a)).reasons;
  return { date, color, windows, reasons };
}

export function windowsText(windows: DayResult["windows"]) {
  return windows
    .map((w) => (w.from === w.to ? `alle ${formatMinutes(w.from)}` : `tra le ${formatMinutes(w.from)} e le ${formatMinutes(w.to)}`))
    .join(" o ");
}

export function reliabilityLabel(todayKey: string, dateKey: string) {
  const days = Math.round((Date.parse(`${dateKey}T12:00:00Z`) - Date.parse(`${todayKey}T12:00:00Z`)) / 86400000);
  if (days <= 1) return "alta";
  if (days <= 4) return "media";
  return "indicativa";
}
