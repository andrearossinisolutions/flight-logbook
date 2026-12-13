"use client";

import { useRef, useState, useTransition } from "react";
import { deleteFlightGpx, getFlightGpxContent, uploadFlightGpx, type GpxFileInfo } from "@/app/acars/actions";
import { gpxTotalSizeError } from "@/lib/flight-gpx";
import GpxUploadPreview from "./gpx-upload-preview";

/** Blocco facoltativo «GPX del volo» nella schermata finale dell'ACARS. */
export default function AcarsGpxBlock({
  movementId,
  flightDateIso,
  dep,
  arr,
}: {
  movementId: string;
  flightDateIso: string;
  dep?: string | null;
  arr?: string | null;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File[] | null>(null);
  const [saved, setSaved] = useState<GpxFileInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [viewGpx, setViewGpx] = useState<File[] | null>(null);
  const [viewLoadingId, setViewLoadingId] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const onPick = (list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (inputRef.current) inputRef.current.value = "";
    if (files.length > 0) {
      setError(null);
      setPicked(files);
    }
  };

  const confirm = (files: File[]) => {
    if (files.length === 0) {
      setPicked(null);
      return;
    }
    const sizeError = gpxTotalSizeError(files);
    if (sizeError) {
      setError(sizeError);
      setPicked(null);
      return;
    }
    const fd = new FormData();
    files.forEach((f) => fd.append("gpxFiles", f));
    startTransition(async () => {
      try {
        const res = await uploadFlightGpx(movementId, fd);
        if (res.ok) {
          setSaved((cur) => [...cur, ...res.files]);
          setPicked(null);
        } else {
          setError(res.error);
          setPicked(null);
        }
      } catch {
        setError("Salvataggio non riuscito: controlla la connessione o la dimensione dei file e riprova.");
        setPicked(null);
      }
    });
  };

  const view = async (id: string) => {
    setViewLoadingId(id);
    setError(null);
    try {
      const res = await getFlightGpxContent(id);
      if (res.ok) setViewGpx([new File([res.content], res.name, { type: "application/gpx+xml" })]);
      else setError(res.error);
    } catch {
      setError("Impossibile aprire il file: controlla la connessione e riprova.");
    } finally {
      setViewLoadingId(null);
    }
  };

  const remove = (id: string) => {
    if (armed !== id) {
      setArmed(id);
      setTimeout(() => setArmed((a) => (a === id ? null : a)), 4000);
      return;
    }
    setArmed(null);
    startTransition(async () => {
      try {
        const res = await deleteFlightGpx(id);
        if (res.ok) setSaved((cur) => cur.filter((f) => f.id !== id));
        else setError(res.error ?? "Eliminazione non riuscita.");
      } catch {
        setError("Eliminazione non riuscita: controlla la connessione e riprova.");
      }
    });
  };

  return (
    <div className="acars-summary" style={{ width: "100%" }}>
      <h2>GPX del volo (facoltativo)</h2>
      <input
        ref={inputRef}
        type="file"
        accept=".gpx,application/gpx+xml"
        multiple
        hidden
        onChange={(e) => onPick(e.target.files)}
      />
      {saved.length > 0 && (
        <ul>
          {saved.map((f) => (
            <li key={f.id} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <span style={{ wordBreak: "break-all", minWidth: 0, flex: "1 1 100%" }}>{f.name} ({Math.max(1, Math.round(f.size / 1024))} KB)</span>
              <button type="button" className="acars-cancel" style={{ flex: 1, minHeight: 44, padding: "0 12px" }} disabled={pending || viewLoadingId !== null} onClick={() => view(f.id)}>
                {viewLoadingId === f.id ? "Apertura..." : "Visualizza"}
              </button>
              <button type="button" className="acars-cancel" style={{ flex: 1, minHeight: 44, padding: "0 12px" }} disabled={pending} onClick={() => remove(f.id)}>
                {armed === f.id ? "Tocca ancora per eliminare" : "Elimina"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error ? <div className="acars-error" role="alert">{error}</div> : null}
      <div className="acars-summary-actions">
        <button type="button" className="acars-quick" disabled={pending} onClick={() => inputRef.current?.click()}>
          {pending ? "Salvataggio..." : "Aggiungi GPX"}
        </button>
      </div>
      {picked && (
        <GpxUploadPreview
          files={picked}
          dep={dep ?? undefined}
          arr={arr ?? undefined}
          movementId={movementId}
          flightDate={flightDateIso}
          onConfirm={confirm}
          onCancel={() => setPicked(null)}
          existing={saved}
        />
      )}
      {viewGpx && (
        <GpxUploadPreview
          readOnly
          files={viewGpx}
          dep={dep ?? undefined}
          arr={arr ?? undefined}
          movementId={movementId}
          flightDate={flightDateIso}
          onConfirm={() => {}}
          onCancel={() => setViewGpx(null)}
        />
      )}
    </div>
  );
}
