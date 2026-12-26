// Previsioni Open-Meteo per i voli «Prossimamente» (richiesta dedicata, con timeout).
import { candidateDays, evaluateDay, type DayResult, type HourSample, type PointForecast } from "@/lib/flight-idea-eval";
import { formatDateInput } from "@/lib/utils";

const TIMEOUT_MS = 10_000;
const FORECAST_DAYS = 8;

export type IdeaPoint = { name: string; lat: number; lon: number };

type RawForecast = Omit<PointForecast, "name"> | null;
export type ForecastCache = Map<string, Promise<RawForecast>>;

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function clockMinutes(iso: unknown) {
  if (typeof iso !== "string") return null;
  const match = iso.match(/T(\d{2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

async function fetchPoint(lat: number, lon: number): Promise<RawForecast> {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=visibility,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m,cloud_cover_low,temperature_2m,dew_point_2m` +
      `&daily=sunrise,sunset&wind_speed_unit=kn&timezone=Europe%2FRome&forecast_days=${FORECAST_DAYS}`;
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    const h = data.hourly;
    const d = data.daily;
    if (!h?.time || !d?.time) return null;

    const hours: Record<string, HourSample> = {};
    h.time.forEach((time: string, i: number) => {
      hours[time.slice(0, 13)] = {
        windKt: num(h.wind_speed_10m?.[i]),
        gustKt: num(h.wind_gusts_10m?.[i]),
        visibilityM: num(h.visibility?.[i]),
        precipMm: num(h.precipitation?.[i]),
        precipProb: num(h.precipitation_probability?.[i]),
        weatherCode: num(h.weather_code?.[i]),
        lowCloudPct: num(h.cloud_cover_low?.[i]),
        tempC: num(h.temperature_2m?.[i]),
        dewpointC: num(h.dew_point_2m?.[i]),
      };
    });

    const sun: PointForecast["sun"] = {};
    d.time.forEach((date: string, i: number) => {
      const sunrise = clockMinutes(d.sunrise?.[i]);
      const sunset = clockMinutes(d.sunset?.[i]);
      if (sunrise !== null && sunset !== null) sun[date] = { sunrise, sunset };
    });

    return { hours, sun };
  } catch (error) {
    console.warn("[flight-idea] Previsioni non disponibili", error);
    return null;
  }
}

// Cache in memoria per la pagina; il job della mail non la usa (dati sempre aggiornati).
const pageCache = new Map<string, { at: number; forecast: Promise<RawForecast> }>();

function cachedPoint(key: string, lat: number, lon: number, maxAgeMs: number | undefined) {
  if (!maxAgeMs) return fetchPoint(lat, lon);
  const now = Date.now();
  const hit = pageCache.get(key);
  if (hit && now - hit.at < maxAgeMs) return hit.forecast;

  for (const [k, v] of pageCache) if (now - v.at >= maxAgeMs) pageCache.delete(k);
  const forecast = fetchPoint(lat, lon).then((result) => {
    // Gli errori non restano in cache.
    if (!result) pageCache.delete(key);
    return result;
  });
  pageCache.set(key, { at: now, forecast });
  return forecast;
}

export function parseIdeaPoints(pointsJson: string): IdeaPoint[] {
  try {
    const list = JSON.parse(pointsJson);
    return Array.isArray(list)
      ? list.filter((p) => typeof p?.name === "string" && num(p.lat) !== null && num(p.lon) !== null)
      : [];
  } catch {
    return [];
  }
}

export type EvaluableIdea = {
  pointsJson: string;
  outboundMinutes: number;
  returnMinutes: number;
  stopMinutes: number;
  dayPart: string;
  weekdays: string;
  validUntil: Date | null;
};

/** Valuta i giorni da domani a +7. null = previsioni non disponibili (mai «brutto tempo»). */
export async function evaluateIdea(
  idea: EvaluableIdea,
  todayKey: string,
  cache: ForecastCache,
  options: { maxAgeMs?: number } = {}
): Promise<DayResult[] | null> {
  const days = candidateDays(todayKey, idea.weekdays, idea.validUntil ? formatDateInput(idea.validUntil) : null);
  if (days.length === 0) return [];
  const points = parseIdeaPoints(idea.pointsJson);
  if (points.length === 0) return null;

  const forecasts = await Promise.all(
    points.map(async (p): Promise<PointForecast | null> => {
      const key = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
      if (!cache.has(key)) cache.set(key, cachedPoint(key, p.lat, p.lon, options.maxAgeMs));
      const raw = await cache.get(key)!;
      return raw ? { name: p.name, ...raw } : null;
    })
  );
  if (forecasts.some((f) => !f)) return null;

  return days.map((day) => evaluateDay(idea, forecasts as PointForecast[], day));
}
