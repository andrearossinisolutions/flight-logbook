"use client";

import { CARB_ICING_DISCLAIMER, carbIcingMarker, type CarbIcingPeriod } from "@/lib/carb-icing";
import { useEffect, useState } from "react";
import { getWeekendWeatherAction } from "@/app/briefing/actions";

type VisibilityPeriod = { category: string; start: string; end: string; averageVisibilityM: number };

function visibilityMarker(category: string): string {
  if (category === "Sconsigliato") return "🔴";
  if (category === "Marginale") return "🟡";
  return "🟢";
}

function formatVisibility(value: number | null | undefined): string {
  if (value == null) return "N/D";
  if (value < 1000) return "< 1 km";
  if (value > 10000) return "> 10 km";
  return `${(Math.round(value / 100) / 10).toFixed(1)} km`;
}

function VisibilityTimeline({ periods, compact = false }: { periods: VisibilityPeriod[] | null; compact?: boolean }) {
  if (!periods?.length) return null;

  if (compact && periods.length === 1) {
    const [{ category, averageVisibilityM }] = periods;
    return (
      <div title={`${category}: media ${formatVisibility(averageVisibilityM)}`} aria-label={`${category}, media ${formatVisibility(averageVisibilityM)}`}>
        {visibilityMarker(category)} {formatVisibility(averageVisibilityM)}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 1, fontSize: compact ? "0.7rem" : "0.78rem", lineHeight: 1.4 }}>
      {periods.map(({ category, start, end, averageVisibilityM }) => {
        const range = start === end ? start : `${start}–${end}`;
        return (
          <div
            key={`${category}-${start}-${end}`}
            title={`${category}: ${range} · media ${formatVisibility(averageVisibilityM)}`}
            aria-label={`${category}, ${range}, media ${formatVisibility(averageVisibilityM)}`}
            style={{ display: "grid", gridTemplateColumns: "18px minmax(0, 1fr) max-content", alignItems: "center", columnGap: 6, width: "100%", fontVariantNumeric: "tabular-nums" }}
          >
            <span>{visibilityMarker(category)}</span>
            <span>{range}</span>
            <span style={{ textAlign: "right", whiteSpace: "nowrap" }}>{formatVisibility(averageVisibilityM)}</span>
          </div>
        );
      })}
    </div>
  );
}

function CarbIcingTimeline({ periods }: { periods: CarbIcingPeriod[] | null }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3, marginTop: 4 }}>
      <strong>Ghiaccio carburatore:</strong>
      {!periods?.length ? (
        <div>N/D</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 1, fontSize: "0.78rem", lineHeight: 1.4 }}>
          {periods.map(({ level, start, end, cruise, descent }) => {
            const range = start === end ? start : `${start}–${end}`;
            const risk = level === "nd" ? "N/D" : `Crociera: ${cruise} · Discesa: ${descent}`;
            return (
              <div key={`${level}-${start}-${end}`} style={{ display: "grid", gridTemplateColumns: "18px minmax(0, 1fr) max-content", alignItems: "center", columnGap: 6, width: "100%", fontVariantNumeric: "tabular-nums" }}>
                <span>{carbIcingMarker(level)}</span>
                <span>{range}</span>
                <span style={{ textAlign: "right", whiteSpace: "nowrap" }}>{risk}</span>
              </div>
            );
          })}
        </div>
      )}
      <div style={{ fontSize: "0.7rem" }}>{CARB_ICING_DISCLAIMER}</div>
    </div>
  );
}

function VisibilitySummary({ dayData }: { dayData: any }) {
  const periods = dayData.visibilityTimeline as VisibilityPeriod[] | null;

  if (!periods?.length) {
    return <div><strong>Visibilità:</strong> N/D</div>;
  }

  if (periods.length === 1) {
    const [{ category, averageVisibilityM }] = periods;
    return (
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <strong>Visibilità:</strong>
        <span title={`${category}: media diurna ${formatVisibility(averageVisibilityM)}`} aria-label={`${category}, visibilità media ${formatVisibility(averageVisibilityM)}`}>
          {visibilityMarker(category)} {formatVisibility(averageVisibilityM)}
        </span>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <strong>Visibilità:</strong>
      <VisibilityTimeline periods={periods} />
    </div>
  );
}

export default function WeekendWeatherBriefing({
  defaultBase,
  canShare = false,
  embedded = false,
}: {
  defaultBase: string;
  /** Mostra i pulsanti per copiare il link / l'iframe di condivisione (solo utenti loggati) */
  canShare?: boolean;
  /** Versione per iframe: senza margini esterni né pulsanti di condivisione */
  embedded?: boolean;
}) {
  const [shareMsg, setShareMsg] = useState<string | null>(null);

  const copyShare = async (kind: "link" | "iframe") => {
    try {
      const res = await fetch("/api/weekend-weather-share", { method: "POST" });
      const json = await res.json();
      if (!res.ok || !json.token) throw new Error(json.error || "Errore");
      const url = `${window.location.origin}/embed/weekend-weather/${json.token}`;
      const text =
        kind === "link"
          ? url
          : `<iframe src="${url}" style="width:100%;height:100%;border:0" loading="lazy" title="Meteo Weekend"></iframe>`;
      await navigator.clipboard.writeText(text);
      setShareMsg(kind === "link" ? "Link copiato ✓" : "Codice iframe copiato ✓");
    } catch {
      setShareMsg("Impossibile creare il link di condivisione");
    }
    setTimeout(() => setShareMsg(null), 3000);
  };

  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  const loadWeather = async () => {
    setLoading(true);
    setError(null);
    const res = await getWeekendWeatherAction(defaultBase);
    if (res.error) {
      setError(res.error);
    } else {
      setData(res);
    }
    setLoading(false);
  };

  // Caricamento automatico dopo il render della pagina, senza ritardarne l'apertura
  useEffect(() => {
    loadWeather();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultBase]);

  return (
    <div id="weekend-weather" className="card" style={{ marginTop: embedded ? 0 : 48, scrollMarginTop: 64, padding: "28px 32px" }}>
      <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.4rem", fontWeight: 800, display: "flex", alignItems: "center", gap: 10 }}>
        ☀️ Meteo Weekend Generico
        {canShare && !embedded && (
          <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, fontSize: "0.85rem", fontWeight: 400 }}>
            {shareMsg && <span className="muted">{shareMsg}</span>}
            <button type="button" className="btn secondary" onClick={() => copyShare("link")} style={{ padding: "6px 12px", height: "auto", fontSize: "0.85rem" }}>
              🔗 Copia link
            </button>
            <button type="button" className="btn secondary" onClick={() => copyShare("iframe")} style={{ padding: "6px 12px", height: "auto", fontSize: "0.85rem" }}>
              {"</>"} Copia iframe
            </button>
          </span>
        )}
      </h2>
      <p className="muted" style={{ fontSize: "0.9rem", marginBottom: 20 }}>
        Previsioni per Venerdì, Sabato e Domenica con indice di volabilità VFR nel raggio di 100km dalla tua base di <strong>{defaultBase.toUpperCase()}</strong>.
      </p>


      {loading && (
        <div style={{ textAlign: "center", padding: "40px 0", color: "var(--text-muted)" }}>
          <div className="spinner" style={{ margin: "0 auto 16px" }}></div>
          Caricamento delle previsioni meteorologiche da Open-Meteo...
        </div>
      )}

      {error && (
        <div className="error" style={{ padding: 12, borderRadius: 8, marginBottom: 16 }}>
          ⚠️ {error}
          <div style={{ marginTop: 8 }}>
            <button type="button" onClick={loadWeather} className="btn secondary">
              Riprova
            </button>
          </div>
        </div>
      )}

      {data && data.success && (
        <div>
          {/* Griglia giorni del Weekend */}
          <div className="grid grid-3" style={{ gap: 16, marginBottom: 28 }}>
            {["friday", "saturday", "sunday"].map((dayKey) => {
              const dayData = data.baseWeather?.[dayKey];
              const dayLabel = dayKey === "friday" ? `Venerdì (${data.dates.friday})` : dayKey === "saturday" ? `Sabato (${data.dates.saturday})` : `Domenica (${data.dates.sunday})`;
              
              if (!dayData) return null;
              const vfrReasons = dayData.vfrReasons === "Nessuna criticità"
                ? ""
                : dayData.vfrReasons.split(", ").filter((reason: string) => !reason.startsWith("Visibilità")).join(", ");

              return (
                <div key={dayKey} className="card" style={{ padding: 20, backgroundColor: "var(--bg-light)", border: "1px solid var(--border)", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                  <div>
                    <h4 style={{ margin: "0 0 12px", color: "var(--primary)", fontSize: "1rem", fontWeight: 800 }}>{dayLabel}</h4>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
                      <span style={{ fontSize: "2rem" }}>{dayData.weatherEmoji}</span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: "1.1rem" }}>{dayData.weatherText}</div>
                        <div style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>Temp: {dayData.tempMin}°C / {dayData.tempMax}°C</div>
                      </div>
                    </div>
                    
                    <div style={{ fontSize: "0.85rem", lineHeight: 1.6, color: "var(--text-muted)", borderTop: "1px solid var(--border)", paddingTop: 12 }}>
                      <div><strong>Vento:</strong> {dayData.windSpeed} km/h (Raffiche: {dayData.windGusts} km/h)</div>
                      <div><strong>Precipitazioni:</strong> {dayData.precipSum} mm ({dayData.precipProb}%)</div>
                      <VisibilitySummary dayData={dayData} />
                      <CarbIcingTimeline periods={dayData.carbIcingTimeline as CarbIcingPeriod[] | null} />
                    </div>
                  </div>

                  <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px dotted var(--border)" }}>
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap", fontSize: "0.85rem", marginBottom: 4 }}>
                      <span>Indice Volo VFR:</span>
                      <span style={{ color: dayData.vfrColor, fontWeight: 800, fontSize: "1.05rem" }}>
                      {dayData.vfrLabel}
                      </span>
                    </div>
                    {vfrReasons && (
                      <div style={{ fontSize: "0.75rem", color: "#b45309", marginTop: 4, fontStyle: "italic" }}>
                        ⚠️ {vfrReasons}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Dintorni 100km */}
          {data.nearbyWeather && data.nearbyWeather.length > 0 && (
            <div style={{ marginTop: 24 }}>
              <h3 style={{ fontSize: "1.1rem", fontWeight: 800, marginBottom: 12 }}>🗺️ Indice Volabilità nei dintorni (100 km)</h3>
              <div style={{ overflowX: "auto" }}>
                <table className="table" style={{ width: "100%", borderCollapse: "collapse", minWidth: 500 }}>
                  <thead>
                    <tr style={{ borderBottom: "2px solid var(--border)", textAlign: "left" }}>
                      <th style={{ padding: "10px 12px" }}>Aeroporto</th>
                      <th style={{ padding: "10px 12px" }}>Venerdì</th>
                      <th style={{ padding: "10px 12px" }}>Sabato</th>
                      <th style={{ padding: "10px 12px" }}>Domenica</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.nearbyWeather.map((apt: any) => (
                      <tr key={apt.icao} style={{ borderBottom: "1px solid var(--border)" }}>
                        <td style={{ padding: "12px", fontWeight: 700 }}>
                          {apt.icao} <span style={{ fontWeight: 400, fontSize: "0.8rem", color: "var(--text-muted)" }}>({apt.distanceKm} km)</span>
                        </td>
                        <td style={{ padding: "12px", color: apt.weather.friday?.vfrColor, fontWeight: 700 }}>
                          <div>{apt.weather.friday?.weatherEmoji} {apt.weather.friday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") || "N/D"}</div>
                          {apt.weather.friday?.visibilityTimeline && <div style={{ marginTop: 4, color: "var(--text-muted)", fontWeight: 400 }}><VisibilityTimeline periods={apt.weather.friday.visibilityTimeline} compact /></div>}
                        </td>
                        <td style={{ padding: "12px", color: apt.weather.saturday?.vfrColor, fontWeight: 700 }}>
                          <div>{apt.weather.saturday?.weatherEmoji} {apt.weather.saturday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") || "N/D"}</div>
                          {apt.weather.saturday?.visibilityTimeline && <div style={{ marginTop: 4, color: "var(--text-muted)", fontWeight: 400 }}><VisibilityTimeline periods={apt.weather.saturday.visibilityTimeline} compact /></div>}
                        </td>
                        <td style={{ padding: "12px", color: apt.weather.sunday?.vfrColor, fontWeight: 700 }}>
                          <div>{apt.weather.sunday?.weatherEmoji} {apt.weather.sunday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") || "N/D"}</div>
                          {apt.weather.sunday?.visibilityTimeline && <div style={{ marginTop: 4, color: "var(--text-muted)", fontWeight: 400 }}><VisibilityTimeline periods={apt.weather.sunday.visibilityTimeline} compact /></div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
