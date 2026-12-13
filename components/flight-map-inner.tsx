"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatGpxTime, type MapGpxPointInfo } from "@/lib/gpx";
export type { MapGpxPointInfo };
import GpxProfilePanel from "./gpx-profile-panel";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

export interface MapPoint {
  name: string;
  lat: number;
  lon: number;
  isBase: boolean;
  /** true se in almeno un volo il luogo è un atterraggio (non solo sorvolo) */
  isLanding?: boolean;
  flightCount: number;
  draftFlightCount?: number;
  address: string | null;
  hasOverride: boolean;
  lastVisit: string | null;
}

export interface MapRoute {
  from: string;
  to: string;
  fromCoords: { lat: number; lon: number };
  toCoords: { lat: number; lon: number };
  count: number;
  draftCount?: number;
  isDraft?: boolean;
}

export interface MapGpxTrack {
  path: [number, number][];
  /** Dettagli per vertice, stesso indice di `path` (solo mappa interattiva) */
  details?: MapGpxPointInfo[];
  isDraft?: boolean;
  /** "data · PARTENZA → ARRIVO" del volo (solo mappa interattiva, opzionale) */
  label?: string;
  /** Luogo di partenza e di arrivo del volo (solo mappa interattiva, opzionali) */
  dep?: string;
  arr?: string;
}

interface FlightMapProps {
  points: MapPoint[];
  routes: MapRoute[];
  gpxTracks?: MapGpxTrack[];
  onEditPlace?: (name: string) => void;
  /** Quando false, i marker non sono cliccabili/popup (modalità sola visualizzazione, es. link pubblico) */
  interactive?: boolean;
  /** Quando true, mostra il nome di ogni meta permanentemente sotto il pin */
  showLabels?: boolean;
  /** Quando false, nasconde il riquadro "Riepilogo" in alto a destra */
  showSummary?: boolean;
  /** Quando true, la mappa non si muove né zooma (anteprima in modale) */
  frozen?: boolean;
}

export default function FlightMapInner({
  points,
  routes,
  gpxTracks = [],
  onEditPlace,
  interactive = true,
  showLabels = false,
  showSummary = true,
  frozen = false,
}: FlightMapProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const onEditPlaceRef = useRef(onEditPlace);

  // Traccia selezionata per il profilo: tenuta fuori dalle dipendenze dell'effetto
  // principale (ricostruisce tutta la mappa e farebbe perdere zoom e pannello).
  const [selectedTrack, setSelectedTrack] = useState<number | null>(null);
  const selectedTrackRef = useRef<number | null>(null);
  const gpxTracksRef = useRef<MapGpxTrack[]>(gpxTracks);
  const trackLinesRef = useRef<Array<{ line: L.Polyline; isDraft: boolean } | undefined>>([]);
  const profileDotRef = useRef<L.CircleMarker | null>(null);
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    gpxTracksRef.current = gpxTracks;
  }, [gpxTracks]);

  const selectTrack = useCallback((index: number | null) => {
    selectedTrackRef.current = index;
    setSelectedTrack(index);
  }, []);
  const selectTrackRef = useRef(selectTrack);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const applyHighlight = useCallback(() => {
    trackLinesRef.current.forEach((entry, i) => {
      if (!entry) return;
      const base = entry.isDraft ? 3.5 : 4.0;
      entry.line.setStyle({ weight: selectedTrackRef.current === i ? base + 3 : base });
    });
  }, []);

  const removeProfileDot = useCallback(() => {
    if (profileDotRef.current) {
      profileDotRef.current.remove();
      profileDotRef.current = null;
    }
  }, []);

  // Pallino sulla mappa che segue il cursore sul profilo
  const handleProfileHover = useCallback(
    (index: number | null) => {
      const map = mapRef.current;
      const sel = selectedTrackRef.current;
      const track = sel !== null ? gpxTracksRef.current[sel] : undefined;
      if (!map || !track || index === null || !track.path[index]) {
        removeProfileDot();
        return;
      }
      const latlng = track.path[index];
      if (!profileDotRef.current) {
        profileDotRef.current = L.circleMarker(latlng, {
          radius: 7,
          color: "#ffffff",
          weight: 2,
          fillColor: "#1d4e89",
          fillOpacity: 1,
          interactive: false,
        }).addTo(map);
      } else {
        profileDotRef.current.setLatLng(latlng);
      }
    },
    [removeProfileDot]
  );

  const closeProfile = useCallback(() => {
    removeProfileDot();
    selectTrack(null);
  }, [removeProfileDot, selectTrack]);

  // Se i dati cambiano la mappa si ricostruisce: la selezione (indice) non è più valida
  useEffect(() => {
    removeProfileDot();
    selectTrack(null);
  }, [gpxTracks, removeProfileDot, selectTrack]);

  // Evidenzia la traccia scelta e ridimensiona la mappa all'apertura/chiusura del pannello
  useEffect(() => {
    applyHighlight();
    removeProfileDot();
    const map = mapRef.current;
    if (map) setTimeout(() => map.invalidateSize(), 0);
  }, [selectedTrack, isMobile, applyHighlight, removeProfileDot]);

  // ESC chiude il pannello
  useEffect(() => {
    if (selectedTrack === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeProfile();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedTrack, closeProfile]);

  // Aggiorna il ref per evitare chiusure stantie
  useEffect(() => {
    onEditPlaceRef.current = onEditPlace;
  }, [onEditPlace]);

  useEffect(() => {
    if (!mapContainerRef.current) return;

    // Inizializza la mappa solo una volta
    if (!mapRef.current) {
      mapRef.current = L.map(mapContainerRef.current, {
        zoomControl: !frozen,
        dragging: !frozen,
        touchZoom: !frozen,
        scrollWheelZoom: !frozen,
        doubleClickZoom: !frozen,
        boxZoom: !frozen,
        keyboard: !frozen,
      });

      // Aggiungi i tile di OpenTopoMap (rilievi / topografica)
      L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
        maxZoom: 17,
        attribution:
          'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="http://viewfinderpanoramas.org">SRTM</a> | Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (<a href="https://creativecommons.org/licenses/by-sa/3.0/">CC-BY-SA</a>)',
      }).addTo(mapRef.current);

      // Gestione click sui pulsanti "Modifica posizione" dentro i popup Leaflet
      mapRef.current.on("popupopen", (e) => {
        const container = e.popup.getElement();
        if (!container) return;
        const btn = container.querySelector(".edit-location-btn");
        if (btn) {
          btn.addEventListener("click", () => {
            const placeName = btn.getAttribute("data-place-name");
            if (placeName) {
              onEditPlaceRef.current?.(placeName);
            }
          });
        }
      });
    }

    const map = mapRef.current;

    // Rimuovi marker e rotte esistenti prima di ri-disegnare
    map.eachLayer((layer) => {
      if (layer instanceof L.Marker || layer instanceof L.Polyline) {
        map.removeLayer(layer);
      }
    });

    const latLngs: L.LatLngTuple[] = [];
    trackLinesRef.current = [];
    const noHover = window.matchMedia("(hover: none)").matches;
    // Traccia a cui appartiene il tooltip mostrato (su mobile il tap sul tooltip apre il profilo)
    let tooltipTrack: number | null = null;

    // Tooltip sui punti delle tracce GPX: un solo marker e un solo tooltip riusati
    const SNAP_PX = 40;
    let hoverMarker: L.CircleMarker | null = null;
    let hoverTooltip: L.Tooltip | null = null;
    const hideHover = () => {
      if (hoverMarker) {
        hoverMarker.remove();
        hoverMarker = null;
      }
      if (hoverTooltip) {
        hoverTooltip.remove();
        hoverTooltip = null;
      }
    };
    const showHover = (
      latlng: L.LatLngExpression,
      info: MapGpxPointInfo,
      color: string,
      withHint: boolean,
      trackIndex: number
    ) => {
      const lines: string[] = [];
      if (info.t !== null) {
        lines.push(formatGpxTime(info.t));
      }
      if (info.ele !== null) {
        lines.push(`${Math.round(info.ele * 3.28084).toLocaleString("it-IT")} ft`);
      }
      if (info.gs !== null) {
        lines.push(`GS ${Math.round(info.gs * 3.6).toLocaleString("it-IT")} km/h`);
      }
      if (lines.length === 0) {
        hideHover();
        return;
      }
      if (withHint) {
        lines.push(
          noHover
            ? `<div style="margin-top: 6px; padding-top: 6px; border-top: 1px solid #d9e0ea; font-size: 0.85rem; font-weight: 600; font-style: italic; color: #1d4e89;">Tocca per la traccia completa</div>`
            : `<div style="font-size: 0.72rem; font-style: italic; color: #60708a;">Clicca per la traccia completa</div>`
        );
      }
      if (!hoverMarker) {
        hoverMarker = L.circleMarker(latlng, {
          radius: 6,
          color: "#ffffff",
          weight: 2,
          fillColor: color,
          fillOpacity: 1,
          interactive: false,
        }).addTo(map);
      } else {
        hoverMarker.setLatLng(latlng);
        hoverMarker.setStyle({ fillColor: color });
      }
      // Le righe di testo vanno a capo con <br/>, la riga finale (div) è già a blocco
      const textLines = withHint ? lines.slice(0, -1) : lines;
      const hint = withHint ? lines[lines.length - 1] : "";
      const html = `<div style="font-family: sans-serif; font-size: 0.85rem; color: #142033;">${textLines.join("<br/>")}${hint}</div>`;
      tooltipTrack = trackIndex;
      if (!hoverTooltip) {
        hoverTooltip = L.tooltip({
          sticky: false,
          opacity: noHover ? 1 : 0.95,
          offset: [0, -8],
          direction: "top",
          // Su mobile il tooltip è toccabile: il tap su di esso apre il profilo
          interactive: noHover,
          className: noHover ? "gpx-tooltip-touch" : undefined,
        })
          .setLatLng(latlng)
          .setContent(html)
          .addTo(map);
        const el = hoverTooltip.getElement();
        if (noHover && el) {
          // Il click non deve arrivare alla mappa (chiuderebbe tooltip e pannello)
          L.DomEvent.disableClickPropagation(el);
          L.DomEvent.on(el, "click", (ev) => {
            L.DomEvent.stop(ev);
            const target = tooltipTrack;
            hideHover();
            if (target !== null) selectTrackRef.current(target);
          });
        }
      } else {
        hoverTooltip.setLatLng(latlng).setContent(html);
        if (!map.hasLayer(hoverTooltip)) hoverTooltip.addTo(map);
      }
    };
    const onMapClick = () => {
      hideHover();
      // Click su mappa vuota: chiude il profilo (i drag non generano "click")
      selectTrackRef.current(null);
    };
    map.on("click", onMapClick);

    // Crea icone personalizzate per evitare problemi di caricamento delle immagini in Next.js
    const homeIcon = L.divIcon({
      html: `
        <div style="
          background-color: var(--primary, #1f6f5b);
          width: 36px;
          height: 36px;
          border-radius: 50%;
          border: 3px solid white;
          box-shadow: 0 4px 12px rgba(20, 32, 51, 0.25);
          display: flex;
          align-items: center;
          justify-content: center;
          color: white;
          font-size: 18px;
          cursor: pointer;
          transition: transform 0.2s ease;
        "
        onmouseover="this.style.transform='scale(1.15)'"
        onmouseout="this.style.transform='scale(1)'"
        >
          🏠
        </div>
      `,
      className: "custom-home-marker",
      iconSize: [36, 36],
      iconAnchor: [18, 18],
      popupAnchor: [0, -18],
    });

    // Aggiungi i marker
    points.forEach((p) => {
      if (typeof p.lat !== "number" || typeof p.lon !== "number" || isNaN(p.lat) || isNaN(p.lon)) {
        return;
      }

      const position: L.LatLngTuple = [p.lat, p.lon];
      latLngs.push(position);

      let currentIcon;
      if (p.isBase) {
        currentIcon = homeIcon;
      } else if (p.isLanding) {
        const isReached = p.flightCount > 0;
        const isScheduledOnly = !isReached && (p.draftFlightCount && p.draftFlightCount > 0);
        const bgColor = isReached ? "#4ade80" : (isScheduledOnly ? "#38bdf8" : "#e05e5e");

        currentIcon = L.divIcon({
          html: `
            <div style="
              background-color: ${bgColor};
              width: 28px;
              height: 28px;
              border-radius: 50%;
              border: 2px solid white;
              box-shadow: 0 3px 8px rgba(20, 32, 51, 0.2);
              display: flex;
              align-items: center;
              justify-content: center;
              color: white;
              font-size: 14px;
              cursor: pointer;
              transition: transform 0.2s ease;
            "
            onmouseover="this.style.transform='scale(1.15)'"
            onmouseout="this.style.transform='scale(1)'"
            >
              🛬
            </div>
          `,
          className: "custom-landing-marker",
          iconSize: [28, 28],
          iconAnchor: [14, 14],
          popupAnchor: [0, -14],
        });
      } else {
        const isReached = p.flightCount > 0;
        const isScheduledOnly = !isReached && (p.draftFlightCount && p.draftFlightCount > 0);
        
        // Colore verde chiaro per raggiunte (#4ade80), azzurro per programmate (#38bdf8), rosso per default (#e05e5e)
        const bgColor = isReached ? "#4ade80" : (isScheduledOnly ? "#38bdf8" : "#e05e5e");

        currentIcon = L.divIcon({
          html: `
            <div style="
              background-color: ${bgColor};
              width: 28px;
              height: 28px;
              border-radius: 50%;
              border: 2px solid white;
              box-shadow: 0 3px 8px rgba(20, 32, 51, 0.2);
              display: flex;
              align-items: center;
              justify-content: center;
              color: white;
              font-size: 14px;
              cursor: pointer;
              transition: transform 0.2s ease;
            "
            onmouseover="this.style.transform='scale(1.15)'"
            onmouseout="this.style.transform='scale(1)'"
            >
              📍
            </div>
          `,
          className: "custom-pin-marker",
          iconSize: [28, 28],
          iconAnchor: [14, 14],
          popupAnchor: [0, -14],
        });
      }

      const marker = L.marker(position, {
        icon: currentIcon,
        title: p.name,
        interactive,
      }).addTo(map);

      if (showLabels) {
        marker.bindTooltip(p.name, {
          permanent: true,
          direction: "bottom",
          offset: [0, 4],
          className: "map-point-label",
        });
      }

      if (!interactive) {
        return;
      }

      // Definisci il contenuto del popup
      let popupContent = "";
      if (p.isBase) {
        popupContent = `
          <div style="font-family: sans-serif; padding: 4px; color: var(--text, #142033); min-width: 180px;">
            <h4 style="margin: 0 0 8px 0; font-size: 1rem; color: var(--primary, #1f6f5b); border-bottom: 1px solid var(--border, #d9e0ea); padding-bottom: 4px;">
              🏠 Base Operativa
            </h4>
            <div style="font-weight: 700; font-size: 1.1rem; margin-bottom: 8px;">${p.name}</div>
            <div style="display: flex; justify-content: space-between; font-size: 0.88rem; margin-bottom: 8px;">
              <span style="color: var(--muted, #60708a);">Numero voli:</span>
              <strong>${p.flightCount}</strong>
            </div>
            ${
              p.draftFlightCount && p.draftFlightCount > 0
                ? `
              <div style="display: flex; justify-content: space-between; font-size: 0.88rem; margin-bottom: 8px;">
                <span style="color: var(--muted, #60708a);">Voli programmati:</span>
                <strong>${p.draftFlightCount}</strong>
              </div>
            `
                : ""
            }
            <button class="edit-location-btn" data-place-name="${p.name}" style="background: none; border: none; color: var(--primary, #1f6f5b); text-decoration: underline; font-size: 0.82rem; padding: 0; margin-top: 8px; cursor: pointer; display: block; text-align: left; font-family: inherit;">
              ✏️ Modifica posizione
            </button>
          </div>
        `;
      } else {
        const isReached = p.flightCount > 0;
        const isScheduledOnly = !isReached && (p.draftFlightCount && p.draftFlightCount > 0);

        if (isScheduledOnly) {
          popupContent = `
            <div style="font-family: sans-serif; padding: 4px; color: var(--text, #142033); min-width: 180px;">
              <h4 style="margin: 0 0 8px 0; font-size: 1rem; color: #0284c7; border-bottom: 1px solid var(--border, #d9e0ea); padding-bottom: 4px;">
                ✈️ Destinazione Programmata
              </h4>
              <div style="font-weight: 700; font-size: 1.1rem; margin-bottom: 8px;">${p.name}</div>
              <div style="display: flex; justify-content: space-between; font-size: 0.88rem; margin-bottom: 8px;">
                <span style="color: var(--muted, #60708a);">Voli programmati:</span>
                <strong>${p.draftFlightCount}</strong>
              </div>
              <button class="edit-location-btn" data-place-name="${p.name}" style="background: none; border: none; color: var(--primary, #1f6f5b); text-decoration: underline; font-size: 0.82rem; padding: 0; margin-top: 8px; cursor: pointer; display: block; text-align: left; font-family: inherit;">
                ✏️ Modifica posizione
              </button>
            </div>
          `;
        } else {
          popupContent = `
            <div style="font-family: sans-serif; padding: 4px; color: var(--text, #142033); min-width: 180px;">
              <h4 style="margin: 0 0 8px 0; font-size: 1rem; color: #16a34a; border-bottom: 1px solid var(--border, #d9e0ea); padding-bottom: 4px;">
                📍 Destinazione Visitata
              </h4>
              <div style="font-weight: 700; font-size: 1.1rem; margin-bottom: 8px;">${p.name}</div>
              <div style="display: flex; justify-content: space-between; font-size: 0.88rem; margin-bottom: 8px;">
                <span style="color: var(--muted, #60708a);">Numero voli:</span>
                <strong>${p.flightCount}</strong>
              </div>
              ${
                p.draftFlightCount && p.draftFlightCount > 0
                  ? `
                <div style="display: flex; justify-content: space-between; font-size: 0.88rem; margin-bottom: 8px;">
                  <span style="color: var(--muted, #60708a);">Voli programmati:</span>
                  <strong>${p.draftFlightCount}</strong>
                </div>
              `
                  : ""
              }
              ${
                p.lastVisit
                  ? `
                <div style="font-size: 0.8rem; color: var(--muted, #60708a); border-top: 1px dashed var(--border, #d9e0ea); padding-top: 6px; margin-top: 4px; margin-bottom: 8px;">
                  Ultima visita: ${p.lastVisit}
                </div>
              `
                  : ""
              }
              <button class="edit-location-btn" data-place-name="${p.name}" style="background: none; border: none; color: var(--primary, #1f6f5b); text-decoration: underline; font-size: 0.82rem; padding: 0; margin-top: 8px; cursor: pointer; display: block; text-align: left; font-family: inherit;">
                ✏️ Modifica posizione
              </button>
            </div>
          `;
        }
      }

      marker.bindPopup(popupContent);
    });

    // Aggiungi le rotte (linee di collegamento)
    routes.forEach((r) => {
      if (
        typeof r.fromCoords.lat !== "number" ||
        typeof r.fromCoords.lon !== "number" ||
        typeof r.toCoords.lat !== "number" ||
        typeof r.toCoords.lon !== "number"
      ) {
        return;
      }

      const path: L.LatLngTuple[] = [
        [r.fromCoords.lat, r.fromCoords.lon],
        [r.toCoords.lat, r.toCoords.lon],
      ];

      // Se la rotta è solo pianificata, usiamo una linea azzurra tratteggiata
      const isDraftRoute = !!r.isDraft;
      const polyline = L.polyline(path, {
        color: isDraftRoute ? "#38bdf8" : "#e6007e",
        weight: isDraftRoute ? 3.5 : 4.0 + Math.min(6.0, r.count * 0.75),
        opacity: isDraftRoute ? 0.85 : 1.0,
        dashArray: isDraftRoute ? "6, 8" : undefined,
        lineCap: "round",
        lineJoin: "round",
      }).addTo(map);

      // Aggiungi un tooltip che segue il mouse lungo la rotta
      polyline.bindTooltip(
        `
        <div style="font-family: sans-serif; font-size: 0.85rem; padding: 2px; color: #142033;">
          Rotta: <strong>${r.from}</strong> ⇄ <strong>${r.to}</strong><br/>
          ${isDraftRoute 
            ? `Voli programmati: <strong>${r.draftCount || 1}</strong>`
            : `Voli effettuati: <strong>${r.count}</strong>${r.draftCount && r.draftCount > 0 ? `<br/>Voli programmati: <strong>${r.draftCount}</strong>` : ""}`
          }
        </div>
      `,
        {
          sticky: true,
          opacity: 0.95,
        }
      );
    });

    // Aggiungi i tragitti reali registrati via GPX, al posto delle linee rette
    gpxTracks.forEach((t, trackIndex) => {
      if (t.path.length < 2) return;

      t.path.forEach((p) => latLngs.push(p));

      const isDraftTrack = !!t.isDraft;
      const trackColor = isDraftTrack ? "#38bdf8" : "#e6007e";
      const trackLine = L.polyline(t.path, {
        color: trackColor,
        weight: isDraftTrack ? 3.5 : 4.0,
        opacity: isDraftTrack ? 0.85 : 1.0,
        dashArray: isDraftTrack ? "6, 8" : undefined,
        lineCap: "round",
        lineJoin: "round",
        bubblingMouseEvents: false,
      }).addTo(map);

      trackLinesRef.current[trackIndex] = { line: trackLine, isDraft: isDraftTrack };
      if (selectedTrackRef.current === trackIndex) {
        trackLine.setStyle({ weight: (isDraftTrack ? 3.5 : 4.0) + 3 });
      }

      const details = t.details;
      if (interactive && details && details.length === t.path.length) {
        // Vertice più vicino al cursore (in pixel); mouse e tap (click) usano la stessa logica
        const onMove = (e: L.LeafletMouseEvent): boolean => {
          let best = -1;
          let bestDist = Infinity;
          for (let i = 0; i < t.path.length; i++) {
            const pt = map.latLngToContainerPoint(t.path[i]);
            const d = pt.distanceTo(e.containerPoint);
            if (d < bestDist) {
              bestDist = d;
              best = i;
            }
          }
          if (best < 0 || bestDist > SNAP_PX) {
            hideHover();
            return false;
          }
          showHover(t.path[best], details[best], trackColor, true, trackIndex);
          return true;
        };
        // Fascia di aggancio invisibile e larga sopra la traccia visibile
        const hitLine = L.polyline(t.path, {
          opacity: 0,
          weight: 24,
          interactive: true,
          bubblingMouseEvents: false,
        }).addTo(map);
        if (!noHover) {
          // Solo con il mouse: su touch gli eventi mouse sintetici chiuderebbero il tooltip
          hitLine.on("mousemove", onMove);
          hitLine.on("mouseout", hideHover);
        }
        hitLine.on("click", (e) => {
          L.DomEvent.stopPropagation(e.originalEvent);
          if (noHover) {
            // Tap sulla traccia: mostra/sposta il tooltip; si apre toccando il tooltip
            onMove(e);
          } else {
            selectTrackRef.current(trackIndex);
          }
        });
      }
    });

    // Centra e adatta la mappa
    if (latLngs.length > 0) {
      if (latLngs.length === 1) {
        // Se c'è solo un punto (es. solo la casa o una sola destinazione)
        map.setView(latLngs[0], 12);
      } else {
        const bounds = L.latLngBounds(latLngs);
        map.fitBounds(bounds, {
          padding: [50, 50],
          maxZoom: 14,
        });
      }
    } else {
      // Centro sull'Italia se non ci sono punti
      map.setView([42.0, 12.5], 6);
    }

    return () => {
      map.off("click", onMapClick);
      hideHover();
    };
  }, [points, routes, gpxTracks, interactive, showLabels]);

  const selectedData =
    interactive && selectedTrack !== null ? gpxTracks[selectedTrack] : undefined;
  const panelDetails = selectedData?.details;

  return (
    <div style={{ position: "relative", flex: 1, display: "flex", flexDirection: "column", height: "100%" }}>
      {/* Stile CSS per spostare i controlli di zoom di Leaflet al di sotto della navbar flottante e per le etichette dei pin */}
      <style dangerouslySetInnerHTML={{ __html: `
        .leaflet-top {
          top: ${interactive ? "92px" : "12px"} !important;
        }
        .gpx-tooltip-touch {
          cursor: pointer;
          padding: 10px 14px;
          min-width: 150px;
        }
        .map-point-label {
          background: rgba(20, 32, 51, 0.82);
          color: white;
          border: none;
          box-shadow: none;
          font-size: 12px;
          font-weight: 600;
          padding: 2px 6px;
          border-radius: 6px;
        }
        .map-point-label::before {
          display: none;
        }
      `}} />

      {/* Informazioni sovrapposte alla mappa in alto a destra */}
      {showSummary && (
        <div
          style={{
            position: "absolute",
            top: 150,
            right: 12,
            zIndex: 1000,
            background: "rgba(255, 255, 255, 0.9)",
            backdropFilter: "blur(10px)",
            border: "1px solid var(--border)",
            padding: "10px 16px",
            borderRadius: 12,
            boxShadow: "0 4px 15px rgba(0,0,0,0.06)",
            maxWidth: 240,
          }}
        >
          <h3 style={{ margin: "0 0 6px 0", fontSize: "0.95rem", color: "var(--text)" }}>Riepilogo</h3>
          <p style={{ margin: "0 0 4px 0", fontSize: "0.85rem", color: "var(--muted)" }}>
            Destinazioni: <strong>{points.filter(p => !p.isBase).length}</strong>
          </p>
          <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--muted)" }}>
            Base: <strong>{points.find(p => p.isBase)?.name || "Non impostata"}</strong>
          </p>
        </div>
      )}

      <div
        ref={mapContainerRef}
        style={{
          flex: 1,
          width: "100%",
          height: "100%",
          overflow: "hidden",
          minHeight: 0,
        }}
      />

      {panelDetails && (
        <GpxProfilePanel
          key={selectedTrack}
          details={panelDetails}
          label={selectedData?.label}
          dep={selectedData?.dep}
          arr={selectedData?.arr}
          onHoverIndex={handleProfileHover}
          onClose={closeProfile}
        />
      )}
    </div>
  );
}
