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
  /** precipitazione oraria (mm), probabilità (%, solo informativa) e codice meteo WMO */
  precipMm?: number | null;
  precipProb?: number | null;
  weatherCode?: number | null;
  /** vento e raffiche a 10 m (km/h); le soglie sono in nodi */
  windKmh?: number | null;
  gustKmh?: number | null;
};

export type ParamResult = { severity: Severity | null; note: string; /** valore leggibile per il dettaglio */ detail?: string; /** valori numerici grezzi per mostrare intervalli */ raw?: RawValue[]; /** testo aggiuntivo non numerico */ extra?: string; /** rischio carburatore in crociera/discesa (Basso/Leggero/Moderato/Serio) */ cruise?: string; descent?: string; /** zona del diagramma carb icing */ level?: CarbIcingLevel | "nd" };
export type RawValue = { label: string; value: number; unit: string; decimals: number };

/** Codici meteo WMO di precipitazione (pioggia, pioggerella, neve, rovesci, temporali). */
export function isPrecipitationCode(code: number): boolean {
  return (code >= 51 && code <= 67) || (code >= 71 && code <= 77) || (code >= 80 && code <= 86) || code >= 95;
}

/** Registro estendibile: per aggiungere un parametro basta un nuovo elemento (e il suo input). */
export const WEATHER_PARAMS: Array<{ id: string; label: string; /** tetto alla severità con cui il parametro conta nell'aggregato (ora/fascia/barra); le celle di dettaglio mostrano la severità reale */ maxSeverity?: Severity; toSeverity: (input: ConditionInput) => ParamResult }> = [
  {
    id: "precipitation",
    label: "Precipitazioni",
    toSeverity: ({ precipMm, precipProb, weatherCode }) => {
      const mm = typeof precipMm === "number" ? precipMm : null;
      const code = typeof weatherCode === "number" ? weatherCode : null;
      if (mm == null && code == null) return { severity: null, note: "Precipitazioni N/D", detail: "N/D" };
      // la probabilità è solo informativa (raw con label "prob"): non entra in severità, ragioni né raggruppamenti
      const rawList: RawValue[] = [];
      if (mm != null) rawList.push({ label: "", value: mm, unit: "mm", decimals: 1 });
      if (typeof precipProb === "number") rawList.push({ label: "prob", value: precipProb, unit: "%", decimals: 0 });
      const raw = rawList.length ? rawList : undefined;
      // la probabilità non entra nella severità; il nome ragione resta senza mm per non spezzare le fasce
      if ((mm != null && mm > 0.1) || (code != null && isPrecipitationCode(code))) return { severity: 3, note: "Precipitazioni", detail: mm != null ? `${mm.toFixed(1).replace(".", ",")} mm` : undefined, raw };
      return { severity: 0, note: "", detail: mm != null ? `${mm.toFixed(1).replace(".", ",")} mm` : undefined, raw };
    },
  },
  {
    id: "visibility",
    label: "Visibilità",
    toSeverity: ({ visibilityM }) => {
      if (visibilityM == null) return { severity: null, note: "Visibilità N/D", detail: "N/D" };
      const detail = visibilityM < 1000 ? "< 1 km" : visibilityM > 10000 ? "> 10 km" : `${(Math.round(visibilityM / 100) / 10).toFixed(1)} km`;
      const raw = [{ label: "", value: visibilityM / 1000, unit: "km", decimals: 1 }];
      if (visibilityM < 2500) return { severity: 3, note: "Visibilità < 2,5 km", detail, raw };
      if (visibilityM <= 5000) return { severity: 1, note: "Visibilità 2,5–5 km", detail, raw };
      return { severity: 0, note: "", detail, raw };
    },
  },
  {
    id: "wind",
    label: "Vento",
    toSeverity: ({ windKmh, gustKmh }) => {
      if (typeof windKmh !== "number" || typeof gustKmh !== "number") return { severity: null, note: "Vento N/D", detail: "N/D" };
      const windKt = windKmh / 1.852;
      const gustKt = gustKmh / 1.852;
      const detail = `${Math.round(windKmh)} km/h (raff. ${Math.round(gustKmh)})`;
      const raw: RawValue[] = [{ label: "", value: windKmh, unit: "km/h", decimals: 0 }, { label: "raffiche", value: gustKmh, unit: "km/h", decimals: 0 }];
      if (gustKt > 22 || windKt > 18) return { severity: 3, note: "Vento forte", detail, raw };
      if (gustKt > 15 || windKt > 12) return { severity: 1, note: "Vento moderato", detail, raw };
      return { severity: 0, note: "", detail, raw };
    },
  },
  {
    id: "carbIcing",
    label: "Ghiaccio carb.",
    maxSeverity: 1, // nell'ora e nella fascia il ghiaccio non supera il giallo
    toSeverity: (input) => {
      const { carbIcingLevel } = input;
      const r = { ...carbToSeverity(carbIcingLevel), level: carbIcingLevel };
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
      return { ...r, detail: parts.join(" · ") || undefined, raw: raw.length ? raw : undefined, extra: extra || undefined, cruise: input.carbCruise || undefined, descent: input.carbDescent || undefined };
    },
  },
];

function carbToSeverity(level: CarbIcingLevel | "nd"): ParamResult {
  switch (level) {
    case "low":
      return { severity: 0, note: "" };
    case "light":
      return { severity: 1, note: "Ghiaccio carb. leggero" };
    case "light-serious":
    case "moderate":
      return { severity: 1, note: "Ghiaccio carb. moderato" };
    case "serious":
      return { severity: 2, note: "Ghiaccio carb. serio" };
    default:
      return { severity: null, note: "Ghiaccio carb. N/D" };
  }
}

/** Zone di ghiaccio dalla meno alla più grave; N/D prima di quelle pesanti (dato ignoto, non tranquillo). */
const ICE_ORDER: Array<CarbIcingLevel | "nd"> = ["low", "light", "nd", "light-serious", "moderate", "serious"];
const HEAVY_ICE_FROM = ICE_ORDER.indexOf("light-serious");
const iceRank = (h: HourCondition) => Math.max(0, ICE_ORDER.indexOf(h.params?.find((p) => p.id === "carbIcing")?.level ?? "low"));

export type HourCondition = {
  hour: number;
  /** null = dato non disponibile (mai verde, mai nelle finestre) */
  severity: Severity | null;
  /** motivi dei parametri limitanti (a parità, tutti); vuoto se verde */
  reasons: string[];
  /** dettaglio per parametro (assente nei dati salvati prima di questa aggiunta) */
  params?: Array<{ id: string; label: string; severity: Severity | null; detail?: string; raw?: RawValue[]; extra?: string; cruise?: string; descent?: string; level?: CarbIcingLevel | "nd" }>;
};

export type BestWindows = {
  /** severità della fascia proposta; null se tutto N/D */
  severity: Severity | null;
  windows: Array<{ start: string; end: string; hours: number }>;
};

const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;

export function evaluateHour(hour: number, input: ConditionInput): HourCondition {
  const results = WEATHER_PARAMS.map((p) => p.toSeverity(input));
  const params = WEATHER_PARAMS.map((p, i) => ({ id: p.id, label: p.label, severity: results[i].severity, detail: results[i].detail, raw: results[i].raw, extra: results[i].extra, cruise: results[i].cruise, descent: results[i].descent, level: results[i].level }));
  // Severità efficace = reale, con il tetto del parametro (maxSeverity) se presente.
  const eff = results.map((r, i) => (r.severity == null ? null : (Math.min(r.severity, WEATHER_PARAMS[i].maxSeverity ?? 3) as Severity)));
  const known = results.map((r, i) => ({ note: r.note, severity: eff[i] })).filter((r): r is { note: string; severity: Severity } => r.severity != null);
  const unknown = results.filter((r) => r.severity == null);
  if (known.length === 0) return { hour, severity: null, reasons: unknown.map((r) => r.note), params };
  const max = Math.max(...known.map((r) => r.severity)) as Severity;
  const reasons = max === 0 ? [] : known.filter((r) => r.severity === max).map((r) => r.note);
  // Un parametro N/D con gli altri verdi: l'ora non è affidabile, quindi non verde.
  if (unknown.length > 0 && max < 1) return { hour, severity: null, reasons: unknown.map((r) => r.note), params };
  return { hour, severity: max, reasons: unknown.length > 0 ? [...reasons, ...unknown.map((r) => r.note)] : reasons, params };
}

/**
 * Fasce migliori: severità più bassa con almeno 2 ore di fila; se non è verde, a parità di severità le ore con meno ghiaccio.
 * Fasce più brevi solo se non ce ne sono di 2 ore, o se l'alternativa gialla comprende ore di ghiaccio pesante.
 */
export function computeBestWindows(hours: HourCondition[]): BestWindows {
  const sorted = [...hours].sort((a, b) => a.hour - b.hour);
  const known = sorted.filter((h) => h.severity != null);
  if (known.length === 0) return { severity: null, windows: [] };

  const runsAt = (sev: number, maxIce: number) => {
    const runs: HourCondition[][] = [];
    let cur: HourCondition[] = [];
    for (const h of sorted) {
      const ok = h.severity === sev && iceRank(h) <= maxIce;
      if (ok && (cur.length === 0 || h.hour === cur[cur.length - 1].hour + 1)) {
        cur.push(h);
      } else {
        if (cur.length) runs.push(cur);
        cur = ok ? [h] : [];
      }
    }
    if (cur.length) runs.push(cur);
    return runs;
  };
  const toWindows = (runs: HourCondition[][]) =>
    runs.map((r) => ({ start: pad(r[0].hour), end: pad(r[r.length - 1].hour + 1), hours: r.length }));

  for (const sev of [0, 1, 2, 3] as const) {
    for (let ice = 0; ice < ICE_ORDER.length; ice++) {
      const long = runsAt(sev, ice).filter((r) => r.length >= 2);
      if (!long.length) continue;
      // ghiaccio pesante solo se non c'è di meglio: anche una singola ora verde, o gialla senza ghiaccio pesante, vale di più
      if (sev === 1 && ice >= HEAVY_ICE_FROM) {
        for (const s of [0, 1] as const) {
          const short = runsAt(s, HEAVY_ICE_FROM - 1);
          if (short.length) return { severity: s, windows: toWindows(short) };
        }
      }
      return { severity: sev, windows: toWindows(long) };
    }
  }
  // Nessuna finestra di almeno 2 ore: fascia più bassa disponibile, anche breve.
  const minSev = Math.min(...known.map((h) => h.severity as number)) as Severity;
  const minIce = Math.min(...known.filter((h) => h.severity === minSev).map(iceRank));
  return { severity: minSev, windows: toWindows(runsAt(minSev, minIce)) };
}

/** Tre fasce di uguale ampiezza che coprono FIRST_HOUR..LAST_HOUR+1 (`to` esclusivo): 07–11, 11–15, 15–19. */
const PERIOD_COUNT = 3;
const PERIOD_SIZE = (LAST_HOUR + 1 - FIRST_HOUR) / PERIOD_COUNT;
const pad2 = (n: number) => String(n).padStart(2, "0");
export const PERIODS = Array.from({ length: PERIOD_COUNT }, (_, i) => {
  const from = FIRST_HOUR + i * PERIOD_SIZE;
  const to = from + PERIOD_SIZE;
  return { label: `${pad2(from)}–${pad2(to)}`, from, to };
});
export type PeriodSummary = { label: string; severity: Severity | null };

/** Severità per fascia: massimo delle severità effettive (già con i tetti) delle ore note; nessuna ora nota = null (N/D). */
export function summarizePeriods(hours: HourCondition[] | null | undefined): PeriodSummary[] {
  if (!hours) return [];
  return PERIODS.map((p) => {
    const known = hours.filter((h) => h.hour >= p.from && h.hour < p.to && h.severity != null).map((h) => h.severity as number);
    return { label: p.label, severity: known.length ? (Math.max(...known) as Severity) : null };
  });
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

export type DayIndex = { label: string; color: string; reasons: string };

/** Ora non rossa con ghiaccio «Serio» in discesa. */
const isHeavyIce = (h: HourCondition) => h.severity != null && h.severity < 3 && iceRank(h) >= HEAVY_ICE_FROM;

/** Severità dell'ora per tutto tranne il ghiaccio, con la stessa regola di evaluateHour sui dati mancanti. */
function severityWithoutIce(h: HourCondition): Severity | null {
  const others = (h.params ?? []).filter((p) => p.id !== "carbIcing").map((p) => p.severity);
  const max = Math.max(0, ...others.map((s) => s ?? 0)) as Severity;
  return max < 1 && others.includes(null) ? null : max;
}

/**
 * Giudizio del giorno dalle 12 fasce orarie (denominatore fisso 12); N/D non conta né come verde né come rosso.
 * Il ghiaccio pesante non entra nel giudizio di base: può solo portare un giorno verde a Discreto.
 */
export function computeDayIndex(hours: HourCondition[]): DayIndex {
  const TOTAL = LAST_HOUR - FIRST_HOUR + 1;
  const base = (h: HourCondition) => (isHeavyIce(h) ? severityWithoutIce(h) : h.severity);
  const known = hours.filter((h) => base(h) != null);
  if (known.length < 6) return { label: "Dati non disponibili", color: SEVERITY_COLORS.nd, reasons: "" };
  const visKm = (h: HourCondition) => h.params?.find((p) => p.id === "visibility")?.raw?.[0]?.value;
  // heavyIce: ore buone per il resto, ma con ghiaccio pesante
  let great = 0, good = 0, red = 0, heavyIce = 0, goodByVis = 0;
  for (const h of known) {
    const sev = base(h);
    if (sev === 3) red++;
    else if (isHeavyIce(h)) heavyIce++;
    else if (sev === 1) good++;
    else if (sev === 0) {
      const v = visKm(h);
      if (v == null || v < 10) { good++; if (v != null) goodByVis++; } else great++;
    }
  }
  const pct = (n: number) => (n / TOTAL) * 100;
  let label: string;
  let color: string;
  if (pct(red) > 50) { label = "Sconsigliato 🔴"; color = "#dc2626"; }
  else if (pct(great) >= 70 && red === 0 && !hours.some(isHeavyIce)) { label = "Ottimo 🟢"; color = "#16a34a"; }
  else if (pct(great + good) >= 50 && pct(red) <= 25) { label = "Buono 🟢"; color = "#15803d"; }
  else if (pct(great + good + heavyIce) >= 50 && pct(red) <= 25) { label = "Discreto 🟡"; color = "#a16207"; }
  else { label = "Marginale 🟠"; color = "#ea580c"; }

  // le ore di ghiaccio pesante contano nei motivi come non buone (sev 2) e citano solo il ghiaccio
  const reasonSev = (h: HourCondition) => (isHeavyIce(h) ? 2 : (h.severity as number));
  // motivi di un'ora senza i parametri N/D (accodati in fondo da evaluateHour): per severità del parametro, non per stringa
  const realReasons = (h: HourCondition) => {
    if (isHeavyIce(h)) return h.reasons.filter((r) => r.startsWith("Ghiaccio carb."));
    if (!h.params) return h.reasons.filter((r) => r && !r.endsWith("N/D"));
    const nd = h.params.filter((p) => p.severity == null).length;
    return h.reasons.slice(0, h.reasons.length - nd).filter(Boolean);
  };
  // motivo più frequente tra le ore non volabili (sev 2/3), a parità il più grave; se non ce ne sono, tra le ore sev 1
  const tally = (sevs: number[]) => {
    const counts = new Map<string, { n: number; sev: number }>();
    for (const h of hours) {
      if (h.severity == null) continue;
      if (!sevs.includes(reasonSev(h))) continue;
      for (const r of realReasons(h)) {
        const c = counts.get(r) ?? { n: 0, sev: 0 };
        c.n++;
        c.sev = Math.max(c.sev, reasonSev(h));
        counts.set(r, c);
      }
    }
    return counts;
  };
  let counts = tally([2, 3]);
  if (counts.size === 0 && label !== "Ottimo 🟢") {
    counts = tally([1]);
    if (goodByVis > 0) { const c = counts.get("Visibilità 5–10 km") ?? { n: 0, sev: 1 }; c.n += goodByVis; counts.set("Visibilità 5–10 km", c); }
  }
  const pick = (m: Map<string, { n: number; sev: number }>, skip?: string) =>
    [...m.entries()].filter(([k]) => k !== skip).sort((x, y) => y[1].n - x[1].n || y[1].sev - x[1].sev)[0];
  const full = (k: string) => k.replace("Ghiaccio carb.", "Ghiaccio carburatore");
  // con ore rosse: prima il pericolo più grave (parametro delle ore rosse, con la fascia oraria se non copre tutta la giornata), poi il più frequente tra gli altri;
  // se il giorno è Discreto la causa è il ghiaccio, che va per primo
  const iceTop = label === "Discreto 🟡" ? pick(tally([2])) : undefined;
  const redTop = pick(tally([3]));
  let reasons: string;
  if (redTop) {
    const hrs = known.filter((h) => h.severity === 3 && realReasons(h).includes(redTop[0])).map((h) => h.hour).sort((x, y) => x - y);
    let text = full(redTop[0]);
    if (hrs.length < TOTAL) {
      const runs: string[] = [];
      let s0 = hrs[0], prev = hrs[0];
      for (const hh of [...hrs.slice(1), Infinity]) {
        if (hh !== prev + 1) { runs.push(`${pad2(s0)}–${pad2(prev + 1)}`); s0 = hh; }
        prev = hh;
      }
      text += ` ${runs.join(", ")}`;
    }
    const second = pick(tally([2, 3]), redTop[0]);
    reasons = iceTop ? `${full(iceTop[0])} · ${text}` : second ? `${text} · ${full(second[0])}` : text;
  } else {
    const top = pick(counts);
    // nel motivo del giorno la dicitura è per esteso (le fasce restano abbreviate)
    reasons = top ? full(top[0]) : label === "Ottimo 🟢" ? "Nessuna criticità" : "";
  }
  return { label, color, reasons };
}

// ---- Dettaglio a mini tabella per fascia (solo vista) ----

const fmtNum = (v: number, d: number) => {
  const t = v.toFixed(d).replace(".", ",");
  return /^-0(,0+)?$/.test(t) ? t.slice(1) : t;
};

/** Visibilità in km senza unità: fino a 5 km un decimale, oltre l'intero; ogni estremo segue la regola del proprio valore ("4,2–7"). */
export function formatVisibilityKm(lo: number, hi: number): string {
  const f = (v: number) => (v > 5 ? fmtNum(v, 0) : fmtNum(v, 1));
  const a = f(lo);
  const b = f(hi);
  return a === b ? a : `${a}–${b}`;
}

/** Intervallo compatto senza unità: "-2", "-4…-3". */
export function formatCompactRange(lo: number, hi: number, decimals = 0): string {
  const a = fmtNum(lo, decimals);
  const b = fmtNum(hi, decimals);
  return a === b ? a : `${a}…${b}`;
}

/** Colore delle celle: Basso 0, Leggero e Moderato 1, Serio 2, altro/mancante = null (N/D). */
export function carbLevelToSeverity(text: string | null | undefined): Severity | null {
  switch ((text ?? "").trim().toLowerCase()) {
    case "basso": return 0;
    case "leggero": return 1;
    case "moderato": return 1;
    case "serio": return 2;
    default: return null;
  }
}

function carbText(p: { cruise?: string; descent?: string; extra?: string }, which: "cruise" | "descent"): string | undefined {
  if (p[which]) return p[which];
  const m = p.extra?.match(which === "cruise" ? /crociera:\s*([^·]+)/ : /discesa:\s*([^·]+)/);
  return m?.[1].trim();
}

export type DetailCell = { severity: Severity | null; text: string };
export type DetailRow = {
  start: number;
  end: number;
  /** null se il dato non c'è nei dati salvati o se non piove (riga verde non mostrata) */
  precipitation: DetailCell | null;
  visibility: DetailCell;
  /** "T / Dew" compatto, senza unità (°C è nell'intestazione), null se mancano i dati */
  temps: string | null;
  cruise: DetailCell;
  descent: DetailCell;
  /** colonne limitanti (severità massima > 0 della riga) */
  limiting: Array<"precipitation" | "visibility" | "cruise" | "descent">;
};

/** Righe della mini tabella: ore contigue con le stesse severità (precipitazioni, visibilità, crociera, discesa) e gli stessi livelli di ghiaccio. Null se mancano i dettagli. */
export function buildDetailTable(hours: HourCondition[]): DetailRow[] | null {
  const sorted = [...hours].sort((a, b) => a.hour - b.hour);
  if (!sorted.length || sorted.some((h) => !h.params)) return null;
  type Info = { h: HourCondition; hasPrec: boolean; prec: number | null; prob: number | null; precSev: Severity | null; vis: number | null; visSev: Severity | null; t: number | null; d: number | null; cr?: string; de?: string; crSev: Severity | null; deSev: Severity | null };
  const infos: Info[] = sorted.map((h) => {
    const vp = h.params!.find((p) => p.id === "visibility");
    const cp = h.params!.find((p) => p.id === "carbIcing");
    const pp = h.params!.find((p) => p.id === "precipitation");
    const pr = pp?.raw?.find((r) => r.unit === "mm")?.value;
    const prb = pp?.raw?.find((r) => r.label === "prob")?.value;
    const vr = vp?.raw?.[0]?.value;
    const t = cp?.raw?.find((r) => r.label === "T")?.value;
    const d = cp?.raw?.find((r) => r.label === "dewpoint")?.value;
    const cr = cp ? carbText(cp, "cruise") : undefined;
    const de = cp ? carbText(cp, "descent") : undefined;
    // senza testi, ripiego sulla severità del parametro (mai verde se N/D)
    return {
      h, hasPrec: !!pp, prec: typeof pr === "number" ? pr : null, prob: typeof prb === "number" ? prb : null, precSev: pp ? pp.severity : null,
      vis: typeof vr === "number" ? vr : null, visSev: vp ? vp.severity : null,
      t: typeof t === "number" ? t : null, d: typeof d === "number" ? d : null, cr, de,
      crSev: cp?.severity == null ? null : carbLevelToSeverity(cr), deSev: cp?.severity == null ? null : carbLevelToSeverity(de),
    };
  });
  // leggero e moderato hanno lo stesso colore: il testo tiene separate le righe
  const key = (i: Info) => JSON.stringify([i.hasPrec ? i.precSev : "x", i.visSev, i.crSev, i.deSev, i.cr, i.de]);
  const chunks: Info[][] = [];
  for (const i of infos) {
    const last = chunks[chunks.length - 1];
    if (last && last[last.length - 1].h.hour + 1 === i.h.hour && key(last[0]) === key(i)) last.push(i);
    else chunks.push([i]);
  }
  const nums = (xs: Array<number | null>) => xs.filter((x): x is number => x != null);
  const uniq = (xs: Array<string | undefined>) => Array.from(new Set(xs.filter(Boolean))) as string[];
  return chunks.map((c) => {
    const v = nums(c.map((i) => i.vis));
    const t = nums(c.map((i) => i.t));
    const d = nums(c.map((i) => i.d));
    const f = c[0];
    const crT = uniq(c.map((i) => i.cr));
    const deT = uniq(c.map((i) => i.de));
    const visibility: DetailCell = { severity: f.visSev, text: f.visSev == null || !v.length ? "N/D" : `${formatVisibilityKm(Math.min(...v), Math.max(...v))} km` };
    const pm = nums(c.map((i) => i.prec));
    const pb = nums(c.map((i) => i.prob));
    const mmText = pm.length && Math.max(...pm) < 0.1 ? "< 0,1 mm" : pm.length ? `${formatCompactRange(Math.min(...pm), Math.max(...pm), 1).replace(/,0(?!\d)/g, "")} mm` : "presente";
    const probText = pb.length ? ` (${formatCompactRange(Math.min(...pb), Math.max(...pb))}%)` : "";
    const precipitation: DetailCell | null = !f.hasPrec || f.precSev === 0 ? null : {
      severity: f.precSev,
      text: f.precSev == null ? "N/D" : `${mmText}${probText}`,
    };
    const cruise: DetailCell = { severity: f.crSev, text: f.crSev == null ? "N/D" : crT.join("/") };
    const descent: DetailCell = { severity: f.deSev, text: f.deSev == null ? "N/D" : deT.join("/") };
    const cells: Array<["precipitation" | "visibility" | "cruise" | "descent", Severity | null]> = [["precipitation", f.hasPrec ? f.precSev : 0], ["visibility", f.visSev], ["cruise", f.crSev], ["descent", f.deSev]];
    // la limitante segue la severità aggregata (con il tetto del ghiaccio), le celle restano reali
    const iceCap = WEATHER_PARAMS.find((p) => p.id === "carbIcing")?.maxSeverity ?? 3;
    const effOf = (k: string, s: Severity | null) => (s == null ? 0 : k === "cruise" || k === "descent" ? Math.min(s, iceCap) : s);
    const max = Math.max(0, ...cells.map(([k, s]) => effOf(k, s)));
    return {
      start: c[0].h.hour, end: c[c.length - 1].h.hour + 1, precipitation, visibility,
      temps: t.length && d.length ? `${formatCompactRange(Math.min(...t), Math.max(...t))} / ${formatCompactRange(Math.min(...d), Math.max(...d))}` : null,
      cruise, descent,
      limiting: max > 0 ? cells.filter(([k, s]) => effOf(k, s) === max).map(([k]) => k) : [],
    };
  });
}


/** Testo ed emoji di un codice meteo WMO. */
export function weatherCodeToText(code: number): { text: string; emoji: string } {
  if (code === 0) return { text: "Sereno", emoji: "☀️" };
  if (code === 1 || code === 2) return { text: "Poco nuvoloso", emoji: "🌤️" };
  if (code === 3) return { text: "Coperto", emoji: "☁️" };
  if (code === 45 || code === 48) return { text: "Nebbia", emoji: "🌫️" };
  if (code >= 51 && code <= 57) return { text: "Pioggerella", emoji: "🌧️" };
  if (code >= 61 && code <= 67) return { text: "Pioggia", emoji: "🌧️" };
  if (code >= 71 && code <= 77) return { text: "Neve", emoji: "❄️" };
  if (code >= 80 && code <= 82) return { text: "Rovesci di pioggia", emoji: "🌧️" };
  if (code >= 85 && code <= 86) return { text: "Rovesci di neve", emoji: "❄️" };
  if (code >= 95 && code <= 99) return { text: "Temporale", emoji: "⛈️" };
  return { text: "Variabile", emoji: "⛅" };
}

export type DaytimeHour = { weatherCode?: number | null; precipMm?: number | null; visibilityM?: number | null };

/**
 * Titolo meteo della giornata dalle ore 07-19: una condizione (precipitazione, nebbia) intitola il giorno
 * solo se interessa almeno il 30% delle 12 ore (>= 4); altrimenti vale il cielo più frequente.
 * null se nessuna ora ha dati.
 */
export function summarizeDaytimeWeather(hours: DaytimeHour[]): { text: string; emoji: string } | null {
  const MIN_HOURS = Math.ceil((LAST_HOUR - FIRST_HOUR + 1) * 0.3); // 4
  const code = (h: DaytimeHour) => (typeof h.weatherCode === "number" ? h.weatherCode : null);
  const usable = hours.filter((h) => code(h) != null || typeof h.precipMm === "number" || typeof h.visibilityM === "number");
  if (usable.length === 0) return null;

  // a. precipitazione: tipo peggiore tra le ore di precipitazione
  const rank = (c: number): number => {
    if (c >= 95 && c <= 99) return 5;
    if ((c >= 71 && c <= 77) || (c >= 85 && c <= 86)) return 4;
    if (c >= 61 && c <= 67) return 3;
    if (c >= 80 && c <= 82) return 2;
    if (c >= 51 && c <= 57) return 1;
    return 0;
  };
  const precipHours = usable.filter((h) => (typeof h.precipMm === "number" && h.precipMm > 0.1) || (code(h) != null && isPrecipitationCode(code(h) as number)));
  if (precipHours.length >= MIN_HOURS) {
    let best = 0;
    let bestCode: number | null = null;
    for (const h of precipHours) {
      const c = code(h);
      if (c != null && rank(c) > best) { best = rank(c); bestCode = c; }
    }
    return bestCode != null ? weatherCodeToText(bestCode) : { text: "Pioggia", emoji: "🌧️" };
  }

  // b. nebbia
  const fogHours = usable.filter((h) => code(h) === 45 || code(h) === 48 || (typeof h.visibilityM === "number" && h.visibilityM < 2500));
  if (fogHours.length >= MIN_HOURS) return { text: "Nebbia", emoji: "🌫️" };

  // c. cielo più frequente (a parità il più nuvoloso)
  const sky = [0, 0, 0]; // sereno, poco nuvoloso, coperto
  for (const h of usable) {
    const c = code(h);
    if (c === 0) sky[0]++;
    else if (c === 1 || c === 2) sky[1]++;
    else if (c === 3) sky[2]++;
  }
  if (sky.every((n) => n === 0)) return null;
  const max = Math.max(...sky);
  const idx = sky.lastIndexOf(max);
  return weatherCodeToText([0, 1, 3][idx]);
}
