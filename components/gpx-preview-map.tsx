"use client";

import dynamic from "next/dynamic";
import type { MapPoint } from "./flight-map-inner";

const FlightMapInner = dynamic(() => import("./flight-map-inner"), {
  ssr: false,
  loading: () => (
    <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <span className="muted">Caricamento mappa...</span>
    </div>
  ),
});

function endpoint(name: string, c: { lat: number; lon: number }): MapPoint {
  return {
    name,
    lat: c.lat,
    lon: c.lon,
    isBase: false,
    isLanding: true,
    flightCount: 1,
    address: null,
    hasOverride: false,
    lastVisit: null,
  };
}

/** Mini-mappa non interattiva con una sola traccia e due punti (inizio e fine). */
export default function GpxPreviewMap({
  path,
  first,
  last,
}: {
  path: [number, number][];
  first: { lat: number; lon: number };
  last: { lat: number; lon: number };
}) {
  return (
    <div style={{ height: 220, width: "100%", borderRadius: 10, overflow: "hidden", display: "flex", pointerEvents: "none", touchAction: "pan-y" }}>
      <FlightMapInner
        points={[endpoint("Inizio", first), endpoint("Fine", last)]}
        routes={[]}
        gpxTracks={[{ path }]}
        interactive={false}
        frozen
        showSummary={false}
      />
    </div>
  );
}
