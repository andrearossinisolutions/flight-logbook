"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { buildGpxDetails, formatGpxTime, resolveTrackDirection, type GpxDetails } from "@/lib/gpx";
import { getPlaceCoords, getTrackEndpointNames } from "@/app/acars/actions";
import { MAX_GPX_FILE_BYTES, gpxTotalSizeError } from "@/lib/flight-gpx";
import GpxProfilePanel from "./gpx-profile-panel";
import GpxPreviewMap from "./gpx-preview-map";

type Coords = { lat: number; lon: number };

interface Item {
  file: File;
  info: GpxDetails | null;
  error: string | null;
}

interface Props {
  files: File[];
  /** Chiamata con i file rimasti (quelli non tolti dall'utente) */
  onConfirm: (files: File[]) => void;
  onCancel: () => void;
  /** Etichetta del bottone di conferma (default "Salva tutti") */
  label?: string;
  dep?: string;
  arr?: string;
  /** Tappe intermedie del volo (nomi), per etichettare le tracce */
  stops?: string[];
  /** Volo già salvato (ACARS): il server legge partenza, tappe e destinazione */
  movementId?: string;
  /** Data del volo: se la traccia è più lontana di 1 giorno compare un avviso (non bloccante) */
  flightDate?: Date | string | null;
  /** Sola visualizzazione di un file già salvato: solo "Chiudi", niente salvataggio */
  readOnly?: boolean;
  /** File già salvati: avviso (non bloccante) se uno nuovo ha stesso nome e dimensione */
  existing?: { name: string; size: number }[];
}

// Nomi partenza/arrivo (geocoding) disattivati temporaneamente: nessuna chiamata di rete, niente coppia nel titolo
const ENDPOINT_NAMES_ENABLED: boolean = false;

const noop = () => {};
const DAY_MS = 24 * 60 * 60 * 1000;

function fmtDuration(ms: number): string {
  const min = Math.round(ms / 60000);
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

export default function GpxUploadPreview({ files, onConfirm, onCancel, label = "Salva tutti", dep, arr, stops, movementId, flightDate, readOnly = false, existing }: Props) {
  const [items, setItems] = useState<Item[] | null>(null);
  // Ripiego sul verso dep/arr: undefined = in caricamento; null = non disponibili
  const [coords, setCoords] = useState<{ dep: Coords | null; arr: Coords | null } | null | undefined>(
    dep && arr ? undefined : null,
  );
  // Nomi [primo, ultimo] per file; undefined = in caricamento, null = non disponibili
  const [names, setNames] = useState<[string, string][] | null | undefined>(undefined);

  useEffect(() => {
    if (!ENDPOINT_NAMES_ENABLED || !dep || !arr) {
      setCoords(null);
      return;
    }
    setCoords(undefined);
    let cancelled = false;
    getPlaceCoords([dep, arr])
      .then((res) => {
        if (cancelled) return;
        setCoords({ dep: res[dep.trim().toUpperCase()] ?? null, arr: res[arr.trim().toUpperCase()] ?? null });
      })
      .catch(() => {
        if (!cancelled) setCoords(null);
      });
    return () => {
      cancelled = true;
    };
  }, [dep, arr]);

  const stopsKey = (stops ?? []).join("|");
  useEffect(() => {
    if (!ENDPOINT_NAMES_ENABLED) {
      setNames(null);
      return;
    }
    setNames(undefined);
    if (!items) return;
    const idx = items.map((it, i) => (it.info ? i : -1)).filter((i) => i >= 0).slice(0, 10);
    if (idx.length === 0) {
      setNames(null);
      return;
    }
    let cancelled = false;
    getTrackEndpointNames({
      tracks: idx.map((i) => ({ first: items[i].info!.first, last: items[i].info!.last })),
      flightPlaces: [dep, ...(stops ?? []), arr].filter((p): p is string => !!p && !!p.trim()),
      movementId,
    })
      .then((res) => {
        if (cancelled) return;
        if (!res || res.length !== idx.length) {
          setNames(null);
          return;
        }
        const full: [string, string][] = items.map(() => ["", ""]);
        idx.forEach((i, k) => {
          full[i] = res[k];
        });
        setNames(full);
      })
      .catch(() => {
        if (!cancelled) setNames(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, dep, arr, stopsKey, movementId]);

  // Nomi per file; null finché la risposta non è arrivata (ripiego sul verso dep/arr se non disponibili)
  const pairs: ({ dep: string; arr: string } | null)[] | null = (() => {
    if (!ENDPOINT_NAMES_ENABLED || !items) return null;
    if (names === undefined) return null;
    if (names) return items.map((it, i) => (it.info && names[i]?.[0] ? { dep: names[i][0], arr: names[i][1] } : null));
    if (!dep || !arr || coords === undefined) return null;
    return items.map((it) =>
      it.info && coords && resolveTrackDirection(it.info.first, it.info.last, coords.dep, coords.arr) === "reversed"
        ? { dep: arr, arr: dep }
        : { dep, arr },
    );
  })();
  const validPairs = pairs ? pairs.filter((p, i) => p && items?.[i].info) : [];
  const allSame =
    validPairs.length > 0 && validPairs.every((p) => p!.dep === validPairs[0]!.dep && p!.arr === validPairs[0]!.arr);
  const titlePair = pairs && allSame ? validPairs[0] : null;
  const perFile = !!pairs && validPairs.length > 0 && !allSame;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const out: Item[] = [];
      for (const file of files) {
        if (!/\.gpx$/i.test(file.name)) {
          out.push({ file, info: null, error: "Non è un file .gpx." });
          continue;
        }
        if (file.size > MAX_GPX_FILE_BYTES) {
          out.push({ file, info: null, error: `File troppo grande (massimo ${MAX_GPX_FILE_BYTES / (1024 * 1024)} MB).` });
          continue;
        }
        try {
          const info = buildGpxDetails(await file.text());
          out.push(info ? { file, info, error: null } : { file, info: null, error: "Nessun punto con coordinate: file non salvabile." });
        } catch {
          out.push({ file, info: null, error: "Impossibile leggere il file." });
        }
      }
      if (!cancelled) setItems(out);
    })();
    return () => {
      cancelled = true;
    };
  }, [files]);

  const refTime = useMemo(() => {
    if (!flightDate) return null;
    const t = new Date(flightDate).getTime();
    return Number.isNaN(t) ? null : t;
  }, [flightDate]);

  function remove(index: number) {
    setItems((cur) => (cur ? cur.filter((_, i) => i !== index) : cur));
  }

  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Blocca lo scroll della pagina sotto finché l'anteprima è aperta
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const hasError = !!items?.some((i) => i.error);
  const totalError = items ? gpxTotalSizeError(items.map((i) => i.file)) : null;
  const canSave = !!items && items.length > 0 && !hasError && !totalError;

  if (!mounted) return null;

  // Portale su body: .app-shell-content ha un transform (animazione) che rompe position: fixed
  return createPortal(
    <div
      className="gpx-preview-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={readOnly ? "Traccia GPX" : "Anteprima tracce GPX"}
    >
      <style>{`
        .gpx-preview-overlay {
          position: fixed; inset: 0; z-index: 110; background: rgba(20, 32, 51, 0.55);
          display: flex; align-items: stretch; justify-content: center;
        }
        .gpx-preview-sheet {
          width: 100%; max-width: 900px; background: var(--bg, #fff);
          display: flex; flex-direction: column; height: 100vh; height: 100dvh;
        }
        @media (min-width: 900px) {
          .gpx-preview-overlay { align-items: center; }
          .gpx-preview-sheet { height: auto; max-height: 92dvh; border-radius: 14px; }
        }
        .gpx-preview-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 12px; display: flex; flex-direction: column; gap: 14px; }
        .gpx-preview-foot {
          display: flex; gap: 10px; padding: 12px 12px calc(12px + env(safe-area-inset-bottom, 0px));
          border-top: 1px solid var(--border); flex-wrap: wrap;
        }
        .gpx-preview-foot button { flex: 1; min-height: 52px; font-size: 1.05rem; }
        .gpx-preview-sheet .gpx-profile-panel { --gpx-pad: 0px; --gpx-chart-h: 170px; }
      `}</style>
      <div className="gpx-preview-sheet">
        <div style={{ padding: "calc(12px + env(safe-area-inset-top, 0px)) 12px 0" }}>
          <h3 style={{ margin: 0 }}>{readOnly ? "Traccia GPX" : "Anteprima GPX"}{titlePair ? ` · ${titlePair.dep} → ${titlePair.arr}` : ""}</h3>
          {!readOnly && (
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
              Controlla le tracce prima di salvarle. Finché non confermi non viene scritto nulla.
            </p>
          )}
        </div>
        <div className="gpx-preview-body">
          {!items && <p className="muted">Lettura dei file in corso...</p>}
          {items && items.length === 0 && <p className="muted">Nessun file rimasto.</p>}
          {items?.map((it, i) => {
            const info = it.info;
            const far =
              info && info.start !== null && refTime !== null && Math.abs(info.start - refTime) > DAY_MS;
            const dup =
              !readOnly && !!existing?.some((e) => e.name === it.file.name && e.size === it.file.size);
            return (
              <div key={`${it.file.name}-${i}`} className="card" style={{ margin: 0 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0 }}>
                    <strong style={{ wordBreak: "break-all" }}>{it.file.name}</strong>
                    {info && (
                      <div className="muted" style={{ fontSize: 13 }}>
                        {info.start !== null ? formatGpxTime(info.start) : "data non presente"}
                        {info.durationMs !== null ? ` · ${fmtDuration(info.durationMs)}` : ""}
                        {` · ${(info.distanceM / 1852).toLocaleString("it-IT", { maximumFractionDigits: 1 })} nm`}
                      </div>
                    )}
                    {perFile && pairs?.[i] && (
                      <div className="muted" style={{ fontSize: 13 }}>{pairs[i]!.dep} → {pairs[i]!.arr}</div>
                    )}
                  </div>
                  {!readOnly && (
                    <button type="button" className="btn secondary" style={{ minHeight: 44 }} onClick={() => remove(i)}>
                      Togli questo file
                    </button>
                  )}
                </div>
                {it.error && <p style={{ color: "var(--danger)", margin: "8px 0 0" }}>{it.error}</p>}
                {dup && (
                  <p style={{ color: "#b45309", margin: "8px 0 0", fontSize: 13 }}>
                    Attenzione: un file con lo stesso nome e la stessa dimensione è già salvato per questo volo.
                  </p>
                )}
                {far && (
                  <p style={{ color: "#b45309", margin: "8px 0 0", fontSize: 13 }}>
                    Attenzione: la data della traccia è diversa di oltre un giorno da quella del volo.
                  </p>
                )}
                {info && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }}>
                    <GpxPreviewMap path={info.path} first={info.first} last={info.last} />
                    {info.hasElevation ? (
                      <GpxProfilePanel details={info.details} dep={pairs?.[i]?.dep} arr={pairs?.[i]?.arr} onHoverIndex={noop} onClose={noop} hideClose interactive={false} />
                    ) : (
                      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                        Il file non contiene le quote: niente profilo, ma si può salvare.
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {!readOnly && totalError && <p style={{ color: "var(--danger)", margin: 0, padding: "0 12px" }}>{totalError}</p>}
        <div className="gpx-preview-foot">
          <button type="button" className="btn secondary" onClick={onCancel}>
            {readOnly ? "Chiudi" : "Annulla"}
          </button>
          {!readOnly && (
            <button
              type="button"
              className="btn"
              disabled={!canSave}
              onClick={() => items && onConfirm(items.map((i) => i.file))}
            >
              {label}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
