// Condizioni orarie combinate (visibilità, ghiaccio al carburatore, ...) e finestre migliori della giornata.
// Modulo puro (nessun import server): usato da daily-jobs, dalla card meteo e dalle email.
import type { CarbIcingLevel } from "@/lib/carb-icing";

export type Severity = 0 | 1 | 2 | 3;

export const FIRST_HOUR = 7;
export const LAST_HOUR = 18; // 12 segmenti: 07-08 ... 18-19

export type ConditionInput = {
  visibilityM: number | null | undefined;
  carbIcingLevel: CarbIcingLevel | "nd";
  /** valori grezzi opzionali, solo per il dettaglio */
  tempC?: number | null;
  dewpointC?: number | null;
  carbCruise?: string;
  carbDescent?: string;
};

export type ParamResult = { severity: Severity | null; note: string; /** valore leggibile per il dettaglio */ detail?: string; /** valori numerici grezzi per mostrare intervalli */ raw?: RawValue[]; /** testo aggiuntivo non numerico */ extra?: string };
export type RawValue = { label: string; value: number; unit: string; decimals: number };

/** Registro estendibile: per aggiungere un parametro basta un nuovo elemento (e il suo input). */
export const WEATHER_PARAMS: Array<{ id: string; label: string; toSeverity: (input: ConditionInput) => ParamResult }> = [
  {
    id: "visibility",
    label: "Visibilità",
    toSeverity: ({ visibilityM }) => {
      if (visibilityM == null) return { severity: null, note: "Visibilità N/D", detail: "N/D" };
      const detail = visibilityM < 1000 ? "< 1 km" : visibilityM > 10000 ? "> 10 km" : `${(Math.round(visibilityM / 100) / 10).toFixed(1)} km`;
      const raw = [{ label: "", value: visibilityM / 1000, unit: "km", decimals: 1 }];
      if (visibilityM < 2500) return { severity: 3, note: "Visibilità sconsigliata", detail, raw };
      if (visibilityM <= 5000) return { severity: 1, note: "Visibilità marginale", detail, raw };
      return { severity: 0, note: "", detail, raw };
    },
  },
  {
    id: "carbIcing",
    label: "Ghiaccio carburatore",
    toSeverity: (input) => {
      const { carbIcingLevel } = input;
      const r = carbToSeverity(carbIcingLevel);
      if (carbIcingLevel === "nd") return { ...r, detail: "N/D" };
      const parts: string[] = [];
      if (typeof input.tempC === "number" && typeof input.dewpointC === "number") parts.push(`${Math.round(input.tempC)}°C / dewpoint ${Math.round(input.dewpointC)}°C`);
      if (input.carbCruise) parts.push(`crociera: ${input.carbCruise}`);
      if (input.carbDescent) parts.push(`discesa: ${input.carbDescent}`);
      const raw: RawValue[] = [];
      if (typeof input.tempC === "number" && typeof input.dewpointC === "number") {
        raw.push({ label: "T", value: input.tempC, unit: "°C", decimals: 0 }, { label: "dewpoint", value: input.dewpointC, unit: "°C", decimals: 0 });
      }
      const extra = [input.carbCruise && `crociera: ${input.carbCruise}`, input.carbDescent && `discesa: ${input.carbDescent}`].filter(Boolean).join(" · ");
      return { ...r, detail: parts.join(" · ") || undefined, raw: raw.length ? raw : undefined, extra: extra || undefined };
    },
  },
];

function carbToSeverity(level: CarbIcingLevel | "nd"): ParamResult {
  switch (level) {
    case "low":
      return { severity: 0, note: "" };
    case "light":
      return { severity: 1, note: "Ghiaccio carburatore leggero" };
    case "light-serious":
    case "moderate":
      return { severity: 2, note: "Ghiaccio carburatore moderato" };
    case "serious":
      return { severity: 3, note: "Ghiaccio carburatore serio" };
    default:
      return { severity: null, note: "Ghiaccio carburatore N/D" };
  }
}

export type HourCondition = {
  hour: number;
  /** null = dato non disponibile (mai verde, mai nelle finestre) */
  severity: Severity | null;
  /** motivi dei parametri limitanti (a parità, tutti); vuoto se verde */
  reasons: string[];
  /** dettaglio per parametro (assente nei dati salvati prima di questa aggiunta) */
  params?: Array<{ id: string; label: string; severity: Severity | null; detail?: string; raw?: RawValue[]; extra?: string }>;
};

export type BestWindows = {
  /** severità della fascia proposta; null se tutto N/D */
  severity: Severity | null;
  windows: Array<{ start: string; end: string; hours: number }>;
};

const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;

export function evaluateHour(hour: number, input: ConditionInput): HourCondition {
  const results = WEATHER_PARAMS.map((p) => p.toSeverity(input));
  const params = WEATHER_PARAMS.map((p, i) => ({ id: p.id, label: p.label, severity: results[i].severity, detail: results[i].detail, raw: results[i].raw, extra: results[i].extra }));
  const known = results.filter((r): r is { severity: Severity; note: string } => r.severity != null);
  const unknown = results.filter((r) => r.severity == null);
  if (known.length === 0) return { hour, severity: null, reasons: unknown.map((r) => r.note), params };
  const max = Math.max(...known.map((r) => r.severity)) as Severity;
  const reasons = max === 0 ? [] : known.filter((r) => r.severity === max).map((r) => r.note);
  // Un parametro N/D con gli altri verdi: l'ora non è affidabile, quindi non verde.
  if (unknown.length > 0 && max < 1) return { hour, severity: null, reasons: unknown.map((r) => r.note), params };
  return { hour, severity: max, reasons: unknown.length > 0 ? [...reasons, ...unknown.map((r) => r.note)] : reasons, params };
}

export function computeBestWindows(hours: HourCondition[]): BestWindows {
  const sorted = [...hours].sort((a, b) => a.hour - b.hour);
  const known = sorted.filter((h) => h.severity != null);
  if (known.length === 0) return { severity: null, windows: [] };

  const runsAt = (sev: number) => {
    const runs: HourCondition[][] = [];
    let cur: HourCondition[] = [];
    for (const h of sorted) {
      if (h.severity === sev && (cur.length === 0 || h.hour === cur[cur.length - 1].hour + 1)) {
        cur.push(h);
      } else {
        if (cur.length) runs.push(cur);
        cur = h.severity === sev ? [h] : [];
      }
    }
    if (cur.length) runs.push(cur);
    return runs;
  };
  const toWindows = (runs: HourCondition[][]) =>
    runs.map((r) => ({ start: pad(r[0].hour), end: pad(r[r.length - 1].hour + 1), hours: r.length }));

  for (const sev of [0, 1, 2, 3] as const) {
    const long = runsAt(sev).filter((r) => r.length >= 2);
    if (long.length) return { severity: sev, windows: toWindows(long) };
  }
  // Nessuna finestra di almeno 2 ore: fascia più bassa disponibile, anche breve.
  const minSev = Math.min(...known.map((h) => h.severity as number)) as Severity;
  return { severity: minSev, windows: toWindows(runsAt(minSev)) };
}

/** Raggruppa le ore contigue con stessa severità e stessi motivi (per i motivi sotto la barra). */
export function groupConditions(hours: HourCondition[]) {
  const groups: Array<{ severity: Severity | null; start: string; end: string; reasons: string[] }> = [];
  for (const h of [...hours].sort((a, b) => a.hour - b.hour)) {
    const last = groups[groups.length - 1];
    const key = h.reasons.join("|");
    if (last && last.severity === h.severity && last.reasons.join("|") === key && last.end === pad(h.hour)) {
      last.end = pad(h.hour + 1);
    } else {
      groups.push({ severity: h.severity, start: pad(h.hour), end: pad(h.hour + 1), reasons: h.reasons });
    }
  }
  return groups;
}

export const SEVERITY_COLORS: Record<string, string> = {
  "0": "#16a34a",
  "1": "#eab308",
  "2": "#f97316",
  "3": "#dc2626",
  nd: "#9ca3af",
};
export const SEVERITY_LABELS: Record<string, string> = {
  "0": "Nessuna criticità",
  "1": "Attenzione",
  "2": "Rischio",
  "3": "Sconsigliato",
  nd: "N/D",
};
export const SEVERITY_EMOJI: Record<string, string> = { "0": "🟢", "1": "🟡", "2": "🟠", "3": "🔴", nd: "⚪" };
export const sevKey = (s: Severity | null) => (s == null ? "nd" : String(s));

/** Testo della riga «Migliori»; condiviso da card e mail. */
export function bestWindowsText(best: BestWindows | null | undefined): string {
  if (!best || best.severity == null) return "Dati non disponibili";
  if (best.windows.length === 0) return "Nessuna fascia";
  const list = best.windows.map((w) => `${w.start.slice(0, 5)}–${w.end.slice(0, 5)}`).join(", ");
  if (best.severity === 0) return list;
  return `${list} (fascia meno peggio: ${SEVERITY_LABELS[String(best.severity)].toLowerCase()}, non c'è nessuna fascia tutta verde)`;
}
