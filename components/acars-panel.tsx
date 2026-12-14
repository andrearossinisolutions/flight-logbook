"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  addRefuel,
  clearReportTimer,
  clearTime,
  dismissAcars,
  finalizeFlight,
  saveValues,
  setNextReport,
  setTime,
  syncAcarsEvents,
  type FinalizeResult,
  type ValuesPatch,
} from "@/app/acars/actions";
import AcarsGpxBlock from "@/components/acars-gpx-block";
import { AcarsKeypad } from "@/components/acars-keypad";
import { AcarsSheet, type SheetField } from "@/components/acars-sheet";
import { canConfirm, checkTimes, hobbsToMinutes, phaseOf, resolveTypedTime, splitHobbs, type AcarsData, type TimeKind } from "@/lib/acars-states";
import {
  MAX_QUEUE_EVENTS,
  applyQueue,
  backoffMs,
  expectedFor,
  newEventId,
  readQueue,
  writeQueue,
  type EventSpec,
  type QueuedEvent,
} from "@/lib/acars-queue";
import { formatDateTimeInput } from "@/lib/utils";
import { realBurnLiters } from "@/lib/fuel";
import { DEFAULT_REPORT_MINUTES, formatClock, formatCountdown, timerLevel } from "@/lib/acars-report";

type Props = {
  movementId: string;
  registration: string;
  takeoffPlace: string | null;
  arrivalPlace: string | null;
  flightDateIso: string;
  nextReportAtIso: string | null;
  lastContactAtIso: string | null;
  serverNowIso: string;
  initialData: AcarsData;
  isCompany: boolean;
  isWorkshop: boolean;
  tankCapacityLiters: number | null;
  hangarCapacityLiters: number | null;
  priceNeeded: boolean;
  instructorMinutes: number;
  takeoffAtBase: boolean;
  arrivalAtBase: boolean;
  suggestedHobbsStartMinutes: number | null;
  initialOnboardLiters: number | null;
  initialHangarLiters: number | null;
};

type Sheet =
  | { type: "start" }
  | { type: "arrival" }
  | { type: "hobbsStart" }
  | { type: "time"; kind: TimeKind }
  | { type: "refuel"; when: "before" | "after" };

const TIME_ROWS: Array<{ kind: TimeKind; label: string }> = [
  { kind: "engineOn", label: "Motore acceso" },
  { kind: "takeoffAt", label: "Decollo" },
  { kind: "landingAt", label: "Atterraggio" },
  { kind: "engineOff", label: "Motore spento" },
];

const romeHm = (iso: string | null) => (iso ? formatDateTimeInput(iso).slice(11) : "");
const fmtHobbs = (m: number | null) => {
  const h = splitHobbs(m);
  return h ? `${h.hours}:${String(h.minutes).padStart(2, "0")}` : "—";
};
const fmtL = (v: number | null) => (v === null ? "—" : `${v} L`);
const reportOffKey = (id: string) => `acars-report-off-${id}`;
const readReportOff = (id: string) => {
  try {
    return window.localStorage.getItem(reportOffKey(id)) === "1";
  } catch {
    return false;
  }
};
const writeReportOff = (id: string, off: boolean) => {
  try {
    if (off) window.localStorage.setItem(reportOffKey(id), "1");
    else window.localStorage.removeItem(reportOffKey(id));
  } catch {
    // best effort: senza storage il riporto disattivato non sopravvive al ricaricamento
  }
};
function PendingIcon() {
  return (
    <svg className="acars-pending" role="img" aria-label="In attesa di sincronizzazione" viewBox="0 0 16 16" width="16" height="16">
      <title>In attesa di sincronizzazione</title>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
const toNum = (v: string | undefined) => (v === undefined || v === "" ? null : Number(v));

type WakeLockSentinelLike = { release: () => Promise<void>; addEventListener: (t: string, cb: () => void) => void };

export function AcarsPanel(props: Props) {
  const { movementId, registration, takeoffPlace, arrivalPlace, flightDateIso, nextReportAtIso, lastContactAtIso, serverNowIso } = props;
  const router = useRouter();
  const exitAcars = async () => {
    const left = queueRef.current.length;
    if (left > 0 && !window.confirm(`Ci sono ${left} eventi non ancora sincronizzati. Restano salvati su questo dispositivo, ma non sul server finché non torni online con questo volo aperto. Uscire comunque?`)) return;
    try {
      await dismissAcars(movementId);
    } catch {
      // best effort: ?noacars=1 evita comunque il rientro immediato
    }
    router.push("/logbook?noacars=1");
  };
  const { isCompany, priceNeeded, takeoffAtBase, arrivalAtBase, suggestedHobbsStartMinutes } = props;

  // Dati del server + coda offline = vista mostrata (con coda vuota coincide con i dati del server).
  const [serverData, setServerData] = useState<AcarsData>(props.initialData);
  const [queue, setQueue] = useState<QueuedEvent[]>([]);
  const queueRef = useRef<QueuedEvent[]>([]);
  const syncingRef = useRef(false);
  const failuresRef = useRef(0);
  const nextTryRef = useRef(0);
  const [syncing, setSyncing] = useState(false);
  const [authBlocked, setAuthBlocked] = useState(false);
  const [queueNote, setQueueNote] = useState<string | null>(null);
  const data = useMemo(() => applyQueue(serverData, queue), [serverData, queue]);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [refuelMode, setRefuelMode] = useState<"tanks" | "own">("own");
  const [defaults, setDefaults] = useState({ onboard: props.initialOnboardLiters, hangar: props.initialHangarLiters });
  const [summary, setSummary] = useState(false);
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [finalResult, setFinalResult] = useState<FinalizeResult | null>(null);
  const phase = phaseOf(data);

  const [mounted, setMounted] = useState(false);
  const [nowMs, setNowMs] = useState(0);
  const [nextAt, setNextAt] = useState<number | null>(nextReportAtIso ? new Date(nextReportAtIso).getTime() : null);
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [quickArmed, setQuickArmed] = useState(false);
  const [clearArmed, setClearArmed] = useState(false);
  const [reportOff, setReportOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [wakeOn, setWakeOn] = useState(false);
  const wakeRef = useRef<WakeLockSentinelLike | null>(null);
  const offsetRef = useRef(0);
  const reqRef = useRef(0);

  const tick = useCallback(() => setNowMs(Date.now() + offsetRef.current), []);

  useEffect(() => {
    const off = new Date(serverNowIso).getTime() - Date.now();
    offsetRef.current = off;
    setNowMs(Date.now() + off);
    setMounted(true);
    const id = setInterval(tick, 1000);
    const onVis = () => tick();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onVis);
    };
  }, [serverNowIso, tick]);

  const acquireWake = useCallback(async () => {
    try {
      const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<WakeLockSentinelLike> } };
      if (!nav.wakeLock || wakeRef.current) return;
      const sentinel = await nav.wakeLock.request("screen");
      wakeRef.current = sentinel;
      setWakeOn(true);
      sentinel.addEventListener("release", () => {
        wakeRef.current = null;
        setWakeOn(false);
      });
    } catch {
      setWakeOn(false);
    }
  }, []);

  // Wake Lock: dopo il primo tocco, riacquisito quando la pagina torna visibile.
  useEffect(() => {
    let touched = false;
    const onFirst = () => {
      touched = true;
      void acquireWake();
    };
    const onVis = () => {
      if (touched && document.visibilityState === "visible") void acquireWake();
    };
    window.addEventListener("pointerdown", onFirst, { once: true });
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pointerdown", onFirst);
      document.removeEventListener("visibilitychange", onVis);
      void wakeRef.current?.release();
    };
  }, [acquireWake]);

  const startTimer = (at: Date) => {
    setError(null);
    setReportOff(false);
    writeReportOff(movementId, false);
    setClearArmed(false);
    // Il timer locale parte subito e non dipende dall'esito del salvataggio.
    setNextAt(at.getTime());
    setKeypadOpen(false);
    const reqId = ++reqRef.current;
    startTransition(async () => {
      try {
        const res = await setNextReport(movementId, at.toISOString());
        if (reqId !== reqRef.current) return;
        if (!res.ok) setError(`Non salvato sul server: ${res.error}`);
      } catch {
        if (reqId !== reqRef.current) return;
        setError("Non salvato sul server: Connessione assente o sessione scaduta. Il timer locale continua.");
      }
    });
  };

  const start30 = () => startTimer(new Date(Date.now() + offsetRef.current + DEFAULT_REPORT_MINUTES * 60000));

  // Doppio tocco: il primo arma, il secondo conferma; l'armo si annulla dopo 4 secondi.
  const quick30 = () => {
    if (!quickArmed) {
      setQuickArmed(true);
      setClearArmed(false);
      return;
    }
    setQuickArmed(false);
    start30();
  };
  useEffect(() => {
    if (!quickArmed) return;
    const id = setTimeout(() => setQuickArmed(false), 4000);
    return () => clearTimeout(id);
  }, [quickArmed]);

  // «Nessun riporto»: stessa conferma a doppio tocco. Il flag resta nel browser (nessuna migration)
  // e impedisce il riavvio automatico al ricaricamento; si azzera all'atterraggio o al nuovo decollo.
  const clearReport = () => {
    if (!clearArmed) {
      setClearArmed(true);
      setQuickArmed(false);
      return;
    }
    setClearArmed(false);
    setQuickArmed(false);
    setReportOff(true);
    writeReportOff(movementId, true);
    setNextAt(null);
    setKeypadOpen(false);
    reqRef.current++;
    startTransition(async () => {
      try {
        await clearReportTimer(movementId);
      } catch {
        // best effort: il flag locale impedisce comunque il riavvio su questo dispositivo
      }
    });
  };
  useEffect(() => {
    if (!clearArmed) return;
    const id = setTimeout(() => setClearArmed(false), 4000);
    return () => clearTimeout(id);
  }, [clearArmed]);

  // Il riporto vale solo in volo (decollo registrato, non atterrato): parte a 30 min al decollo, si azzera all'atterraggio.
  const inFlight = !!data.takeoffAt && !data.landingAt;
  const prevInFlight = useRef(inFlight);
  useEffect(() => {
    if (inFlight && !prevInFlight.current) {
      start30();
    } else if (!inFlight && prevInFlight.current) {
      writeReportOff(movementId, false);
      setReportOff(false);
      setClearArmed(false);
      setNextAt(null);
      setKeypadOpen(false);
      setQuickArmed(false);
      reqRef.current++;
      startTransition(async () => {
        try {
          await clearReportTimer(movementId);
        } catch {
          // best effort: fuori volo il valore salvato viene comunque ignorato
        }
      });
    }
    prevInFlight.current = inFlight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inFlight]);
  // Già in volo al caricamento ma senza riporto salvato: parte a 30 min.
  useEffect(() => {
    if (inFlight && nextAt === null) {
      if (readReportOff(movementId)) setReportOff(true);
      else start30();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openSheet = (next: Sheet) => {
    setSheetError(null);
    if (next.type === "refuel") {
      const atBase = next.when === "before" ? takeoffAtBase : arrivalAtBase;
      setRefuelMode(isCompany && atBase ? "tanks" : "own");
    }
    setSheet(next);
  };
  const closeSheet = () => {
    setSheet(null);
    setSheetError(null);
  };

  const commitQueue = (next: QueuedEvent[]) => {
    queueRef.current = next;
    setQueue(next);
    if (writeQueue(movementId, next)) setQueueNote(null);
    else setQueueNote("Memoria del dispositivo non disponibile: gli eventi in attesa si perdono se chiudi o ricarichi la pagina.");
  };

  const syncNow = useCallback(async () => {
    if (syncingRef.current) return;
    const pending = queueRef.current.filter((e) => !e.error);
    if (pending.length === 0) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await syncAcarsEvents(movementId, pending);
      if (res.ok) {
        failuresRef.current = 0;
        nextTryRef.current = 0;
        setAuthBlocked(false);
        setServerData(res.data);
        const failedById = new Map(res.failed.map((f) => [f.id, f.error]));
        // Gli eventi accodati durante l'invio restano; quelli applicati escono; quelli non validi restano con l'errore.
        commitQueue(
          queueRef.current
            .filter((e) => !res.applied.includes(e.id))
            .map((e) => (failedById.has(e.id) ? { ...e, error: failedById.get(e.id) } : e))
        );
      } else if (res.code === "auth") {
        setAuthBlocked(true);
      } else if (res.code === "invalid") {
        // Terminale (es. volo non più pianificato): niente retry automatico, gli eventi restano con Riprova/Elimina.
        commitQueue(queueRef.current.map((e) => (pending.some((p) => p.id === e.id) ? { ...e, error: res.error } : e)));
      } else {
        if (res.interrupted) {
          // Guasto a metà lotto: gli eventi già applicati sul server escono dalla coda.
          const done = res.interrupted.applied;
          setServerData(res.interrupted.data);
          commitQueue(queueRef.current.filter((e) => !done.includes(e.id)));
        }
        failuresRef.current++;
        nextTryRef.current = Date.now() + backoffMs(failuresRef.current - 1);
      }
    } catch {
      failuresRef.current++;
      nextTryRef.current = Date.now() + backoffMs(failuresRef.current - 1);
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movementId]);

  const authBlockedRef = useRef(false);
  authBlockedRef.current = authBlocked;

  // Carica la coda salvata e prova subito a sincronizzare; poi intervallo con backoff, ritorno online e pagina di nuovo visibile.
  // Non ci si fida di navigator.onLine: si prova e basta.
  useEffect(() => {
    const saved = readQueue(movementId);
    queueRef.current = saved;
    setQueue(saved);
    void syncNow();
    const kick = () => {
      nextTryRef.current = 0;
      void syncNow();
    };
    const id = setInterval(() => {
      if (!authBlockedRef.current && Date.now() >= nextTryRef.current) void syncNow();
    }, 5000);
    const onVis = () => {
      if (document.visibilityState === "visible") kick();
    };
    window.addEventListener("online", kick);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(id);
      window.removeEventListener("online", kick);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [movementId, syncNow]);

  // Avviso all'uscita (chiusura o ricarica) con eventi non sincronizzati.
  useEffect(() => {
    if (queue.length === 0) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [queue.length]);

  const retryEvent = (id: string) => {
    commitQueue(queueRef.current.map((e) => (e.id === id ? { ...e, force: true, error: undefined } : e)));
    nextTryRef.current = 0;
    void syncNow();
  };
  const deleteEvent = (id: string) => commitQueue(queueRef.current.filter((e) => e.id !== id));

  /**
   * Azione che si può accodare (orari, avvio, carburante, orametro). Con coda vuota va online come sempre; se la rete manca
   * (o la sessione è scaduta) l'evento entra in coda e la vista lo mostra subito. Con coda piena si accoda direttamente,
   * per non perdere l'ordine. `build` risolve l'evento lato client (orari digitati compresi) o restituisce un errore.
   */
  const doEvent = (
    build: () => EventSpec | string,
    online: () => Promise<{ ok: true; data: AcarsData } | { ok: false; error: string; code?: string }>,
    onOk?: () => void
  ) => {
    setSheetError(null);
    startTransition(async () => {
      const enqueue = (): boolean => {
        const spec = build();
        if (typeof spec === "string") {
          setSheetError(spec);
          if (!sheet) setError(spec);
          return false;
        }
        if (queueRef.current.length >= MAX_QUEUE_EVENTS) {
          const msg = "Troppi eventi in attesa: aspetta la connessione.";
          setSheetError(msg);
          if (!sheet) setError(msg);
          return false;
        }
        const ev = { ...spec, expected: expectedFor(spec, data), id: newEventId(), createdAt: new Date(Date.now() + offsetRef.current).toISOString() } as QueuedEvent;
        commitQueue([...queueRef.current, ev]);
        setError(null);
        onOk?.();
        nextTryRef.current = 0;
        void syncNow();
        return true;
      };
      if (queueRef.current.length > 0) {
        enqueue();
        return;
      }
      try {
        const res = await online();
        if (!res.ok) {
          if (res.code === "auth") {
            if (enqueue()) setAuthBlocked(true);
            return;
          }
          setSheetError(res.error);
          setError(sheet ? null : res.error);
          return;
        }
        setServerData(res.data);
        setError(null);
        onOk?.();
      } catch {
        enqueue();
      }
    });
  };

  const nowIso = () => new Date(Date.now() + offsetRef.current).toISOString();
  const timeNow = (kind: TimeKind) =>
    doEvent(
      () => ({ op: "time", kind, at: nowIso() }),
      () => setTime(movementId, kind, "now")
    );
  const timeTyped = (kind: TimeKind, hhmm: string, onOk: () => void) =>
    doEvent(
      () => {
        // Stessa risoluzione del server (giorno del volo, mezzanotte, non nel futuro), ma sul dispositivo.
        const order: TimeKind[] = ["engineOn", "takeoffAt", "landingAt", "engineOff"];
        const prevIso = order.slice(0, order.indexOf(kind)).map((k) => data[k]).filter(Boolean).pop() ?? null;
        const r = resolveTypedTime(String(hhmm ?? ""), new Date(flightDateIso), prevIso ? new Date(prevIso) : null, new Date(Date.now() + offsetRef.current));
        return r.ok ? { op: "time", kind, at: r.at.toISOString() } : r.error;
      },
      () => setTime(movementId, kind, "typed", hhmm),
      onOk
    );
  const valuesEvent = (patch: ValuesPatch, start: boolean, onOk?: () => void) =>
    doEvent(
      () => {
        for (const h of [patch.hobbsStart, patch.hobbsEnd]) {
          if (h && hobbsToMinutes(h.hours, h.minutes) === null) return "Orametro: ore intere e minuti da 0 a 59.";
        }
        if (start) {
          const fuel = "fuelStartLiters" in patch ? patch.fuelStartLiters : data.fuelStartLiters;
          if (fuel === null || fuel === undefined) return "Il carburante a bordo alla partenza è obbligatorio.";
        }
        return { op: "values", patch, start };
      },
      () => saveValues(movementId, patch, start),
      onOk
    );
  const submitHobbs = (h: string | undefined, m: string | undefined) => {
    if ((h ?? "") === "" && (m ?? "") === "") return null;
    return { hours: Number(h || 0), minutes: Number(m || 0) };
  };

  const submitSheet = (values: Record<string, string>) => {
    if (!sheet) return;
    if (sheet.type === "time") {
      timeTyped(sheet.kind, values.time, closeSheet);
    } else if (sheet.type === "start") {
      valuesEvent(
        {
          fuelStartLiters: toNum(values.fuel),
          ...(isCompany ? { fuelHangarStartLiters: toNum(values.hangar) } : {}),
          hobbsStart: submitHobbs(values.hobbsH, values.hobbsM),
        },
        true,
        closeSheet
      );
    } else if (sheet.type === "hobbsStart") {
      valuesEvent({ hobbsStart: submitHobbs(values.hobbsH, values.hobbsM) }, false, closeSheet);
    } else if (sheet.type === "arrival") {
      valuesEvent(
        {
          fuelEndLiters: toNum(values.fuel),
          ...(isCompany ? { fuelHangarEndLiters: toNum(values.hangar) } : {}),
          hobbsEnd: submitHobbs(values.hobbsH, values.hobbsM),
        },
        false,
        closeSheet
      );
    } else if (sheet.type === "refuel") {
      const liters = Number(values.liters);
      startTransition(async () => {
        try {
          const res = await addRefuel(movementId, {
            when: sheet.when,
            source: refuelMode,
            liters,
            tanksBeforeLiters: toNum(values.tanks),
            aircraftBeforeLiters: toNum(values.aircraft),
            pricePaid: values.price ? Number(values.price) / 100 : null,
          });
          if (!res.ok) {
            setSheetError(res.error);
            return;
          }
          setServerData(res.data);
          if (refuelMode === "tanks") setDefaults({ onboard: res.onboardLiters, hangar: res.hangarLiters });
          closeSheet();
        } catch {
          setSheetError("Serve la connessione: il rifornimento non si può registrare offline.");
        }
      });
    }
  };

  const gpxBlock = props.isWorkshop ? null : (
    <AcarsGpxBlock movementId={movementId} flightDateIso={props.flightDateIso} dep={props.takeoffPlace} arr={props.arrivalPlace} />
  );

  const doFinalize = () => {
    if (queue.length > 0) return;
    if (!confirmArmed) {
      setConfirmArmed(true);
      return;
    }
    startTransition(async () => {
      try {
        setFinalResult(await finalizeFlight(movementId));
      } catch {
        setFinalResult({ ok: false, error: "Serve la connessione per confermare il volo. Riprova." });
      }
      setConfirmArmed(false);
    });
  };

  const sheetFields = (): { title: string; fields: SheetField[]; submit: string; modes?: { key: string; label: string }[]; notice?: string } | null => {
    if (!sheet) return null;
    const hobbsFields = (min: number | null, label: string, startRef?: number | null): SheetField[] => {
      const h = splitHobbs(min);
      return [
        { key: "hobbsH", label: `${label} ore`, kind: "int", optional: true, initial: h ? String(h.hours) : "", hint: startRef != null ? `Partenza ${fmtHobbs(startRef)}` : undefined },
        { key: "hobbsM", label: `${label} min`, kind: "int", optional: true, initial: h ? String(h.minutes) : "" },
      ];
    };
    if (sheet.type === "time") {
      const row = TIME_ROWS.find((r) => r.kind === sheet.kind);
      return { title: row?.label ?? "Orario", submit: "Invio", fields: [{ key: "time", label: "Orario (HH:MM)", kind: "time", initial: romeHm(data[sheet.kind]) }] };
    }
    if (sheet.type === "start") {
      const fields: SheetField[] = [
        { key: "fuel", label: "A bordo", kind: "int", unit: "L", initial: data.fuelStartLiters !== null ? String(data.fuelStartLiters) : defaults.onboard !== null ? String(Math.round(defaults.onboard)) : "", hint: data.enRouteLiters ? "Prima del rifornimento senza taniche" : undefined },
      ];
      if (isCompany) fields.push({ key: "hangar", label: "Hangar", kind: "int", unit: "L", optional: true, initial: data.fuelHangarStartLiters !== null ? String(data.fuelHangarStartLiters) : defaults.hangar !== null ? String(Math.round(defaults.hangar)) : "" });
      fields.push(...hobbsFields(data.hobbsStartMinutes ?? suggestedHobbsStartMinutes, "Orametro"));
      return { title: phase === "PRE" ? "Avvia volo" : "Dati di partenza", submit: phase === "PRE" ? "Avvia" : "Salva", fields };
    }
    if (sheet.type === "hobbsStart") {
      return { title: "Orametro di partenza", submit: "Salva", fields: hobbsFields(data.hobbsStartMinutes ?? suggestedHobbsStartMinutes, "Orametro") };
    }
    if (sheet.type === "arrival") {
      const fields: SheetField[] = [
        { key: "fuel", label: "A bordo (arrivo)", kind: "int", unit: "L", initial: data.fuelEndLiters !== null ? String(data.fuelEndLiters) : "", hint: data.enRouteLiters ? "Dopo il rifornimento senza taniche" : "Prima di un rifornimento da taniche" },
      ];
      if (isCompany) fields.push({ key: "hangar", label: "Hangar (fine)", kind: "int", unit: "L", optional: true, initial: data.fuelHangarEndLiters !== null ? String(data.fuelHangarEndLiters) : "" });
      fields.push(...hobbsFields(data.hobbsEndMinutes, "Orametro", data.hobbsStartMinutes));
      return { title: "Dati di arrivo", submit: "Salva", fields };
    }
    // Rifornimento: due tastoni (con taniche di società / senza taniche)
    const fields: SheetField[] = [{ key: "liters", label: "Riforniti", kind: "int", unit: "L", initial: "" }];
    if (refuelMode === "tanks") {
      fields.push({ key: "tanks", label: "Taniche prima", kind: "int", unit: "L", initial: defaults.hangar !== null ? String(Math.round(defaults.hangar)) : "" });
      const aboard = sheet.when === "after" && data.fuelEndLiters !== null ? data.fuelEndLiters : sheet.when === "before" && data.fuelStartLiters !== null ? data.fuelStartLiters : defaults.onboard;
      fields.push({ key: "aircraft", label: "A bordo prima", kind: "int", unit: "L", initial: aboard !== null ? String(Math.round(aboard)) : "" });
    } else if (priceNeeded) {
      fields.push({ key: "price", label: "Prezzo", kind: "cents", unit: "euro", initial: "" });
    }
    return {
      title: sheet.when === "before" ? "Rifornimento prima del decollo" : "Rifornimento dopo l'atterraggio",
      submit: "Registra",
      fields,
      modes: isCompany ? [{ key: "tanks", label: "Con taniche di società" }, { key: "own", label: "Senza taniche" }] : undefined,
    };
  };

  const confirmCheck = canConfirm(data, {
    isCompanyAircraft: isCompany,
    tankCapacityLiters: props.tankCapacityLiters,
    hangarCapacityLiters: props.hangarCapacityLiters,
    instructorMinutes: props.instructorMinutes,
  });
  const timeWarnings = checkTimes(data).warnings;
  const burn = realBurnLiters({ fuelStartLiters: data.fuelStartLiters, fuelEnRouteLiters: data.enRouteLiters, fuelEndLiters: data.fuelEndLiters });
  const durationMin = data.hobbsStartMinutes !== null && data.hobbsEndMinutes !== null ? data.hobbsEndMinutes - data.hobbsStartMinutes : null;

  // Cosa è ancora in attesa (solo eventi senza errore definitivo), per l'icona accanto ai valori.
  const waiting = queue.filter((e) => !e.error);
  const waitingKinds = new Set(waiting.flatMap((e) => (e.op === "values" ? [] : [e.kind])));
  const waitingStart = waiting.some((e) => e.op === "values" && (e.start || "fuelStartLiters" in e.patch || "fuelHangarStartLiters" in e.patch || "hobbsStart" in e.patch));
  const waitingEnd = waiting.some((e) => e.op === "values" && ("fuelEndLiters" in e.patch || "fuelHangarEndLiters" in e.patch || "hobbsEnd" in e.patch));
  const eventLabel = (e: QueuedEvent) => {
    if (e.op === "values") return e.start ? "Avvio volo" : "Carburante e orametro";
    const row = TIME_ROWS.find((r) => r.kind === e.kind)?.label ?? "Orario";
    return e.op === "clearTime" ? `${row} (cancellazione)` : `${row} ${romeHm(e.at)}`;
  };
  const failedEvents = queue.filter((e) => e.error);

  const remaining = inFlight && mounted && nextAt !== null ? nextAt - nowMs : null;
  const level = timerLevel(remaining);
  const nowDate = new Date(nowMs);
  const route = [takeoffPlace, arrivalPlace].filter(Boolean).join(" → ") || "—";
  const flightDate = new Date(flightDateIso);

  return (
    <main className={`acars acars-${level}`}>
      <header className="acars-header">
        <div className="acars-header-info">
          <strong>{registration}</strong>
          <span>{route}</span>
          <span className="acars-muted">
            {flightDate.toLocaleDateString("it-IT", { timeZone: "Europe/Rome" })}{" "}
            {flightDate.toLocaleTimeString("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" })}
          </span>
        </div>
        <div className="acars-header-side">
          <span className="acars-clock">{mounted ? formatClock(nowDate) : "--:--"}</span>
          <button type="button" className="acars-exit" onClick={exitAcars}>
            Esci
          </button>
        </div>
      </header>

      {inFlight && reportOff ? (
        <div className="acars-report-off">
          <span>Riporto disattivato</span>
          <button type="button" className="acars-cancel" onClick={start30} disabled={pending}>
            Riattiva ({DEFAULT_REPORT_MINUTES})
          </button>
        </div>
      ) : inFlight ? (
      <>
      <button type="button" className="acars-report-btn" onClick={() => setKeypadOpen(true)}>
        <span className="acars-report-label">Prossimo riporto</span>
        {remaining === null ? (
          <span className="acars-report-main">Imposta riporto</span>
        ) : (
          <>
            <span className="acars-report-main">{formatCountdown(remaining)}</span>
            <span className="acars-report-sub">{mounted ? `alle ${formatClock(new Date(nextAt as number))}` : "\u00a0"}</span>
          </>
        )}
      </button>

      <button type="button" className="acars-quick" onClick={quick30} disabled={pending}>
        {quickArmed ? `Tocca ancora per confermare (${DEFAULT_REPORT_MINUTES})` : `Riportato (${DEFAULT_REPORT_MINUTES})`}
      </button>

      <button type="button" className="acars-quick acars-quick-clear" onClick={clearReport} disabled={pending}>
        {clearArmed ? "Tocca ancora per confermare" : "Nessun riporto"}
      </button>
      </>
      ) : null}

      {queue.length > 0 || queueNote ? (
        <div className="acars-queue" role="status">
          {waiting.length > 0 ? (
            <div className="acars-queue-head">
              <PendingIcon />
              <span>
                {waiting.length === 1 ? "1 evento da sincronizzare" : `${waiting.length} eventi da sincronizzare`}
                {syncing ? " (invio in corso)" : ""}
              </span>
              <button type="button" className="acars-cancel" disabled={syncing} onClick={() => { nextTryRef.current = 0; void syncNow(); }}>
                Riprova ora
              </button>
            </div>
          ) : null}
          {authBlocked ? (
            <div className="acars-warning">
              Sessione scaduta: gli eventi restano salvati su questo dispositivo.{" "}
              <Link href="/login" className="acars-link">Accedi di nuovo</Link>, poi riapri questo volo.
            </div>
          ) : null}
          {queueNote ? <div className="acars-warning">{queueNote}</div> : null}
          {failedEvents.map((e) => (
            <div key={e.id} className="acars-queue-failed">
              <span><b>{eventLabel(e)}</b>: {e.error}</span>
              <span className="acars-queue-actions">
                <button type="button" className="acars-cancel" onClick={() => retryEvent(e.id)}>Riprova</button>
                <button type="button" className="acars-cancel" onClick={() => deleteEvent(e.id)}>Elimina</button>
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <section className="acars-steps" aria-label="Stati del volo">
        {finalResult?.ok && finalResult.confirmed ? (
          <div className="acars-done">
            <strong>Volo chiuso.</strong>
            <Link href="/logbook" className="acars-link">Vai al logbook</Link>
            {gpxBlock}
          </div>
        ) : summary ? (
          <div className="acars-summary">
            <h2>Riepilogo</h2>
            <ul>
              {TIME_ROWS.map((r) => (
                <li key={r.kind}><span>{r.label}</span><b>{romeHm(data[r.kind]) || "—"}</b></li>
              ))}
              <li><span>Carburante partenza</span><b>{fmtL(data.fuelStartLiters)}</b></li>
              <li><span>Rifornimento senza taniche</span><b>{fmtL(data.enRouteLiters)}{data.enRoutePricePaid ? ` (${data.enRoutePricePaid.toFixed(2)} euro)` : ""}</b></li>
              <li><span>Carburante arrivo</span><b>{fmtL(data.fuelEndLiters)}</b></li>
              {isCompany ? (
                <>
                  <li><span>Hangar partenza</span><b>{fmtL(data.fuelHangarStartLiters)}</b></li>
                  <li><span>Hangar fine volo</span><b>{fmtL(data.fuelHangarEndLiters)}</b></li>
                </>
              ) : null}
              <li><span>Orametro partenza</span><b>{fmtHobbs(data.hobbsStartMinutes)}</b></li>
              <li><span>Orametro arrivo</span><b>{fmtHobbs(data.hobbsEndMinutes)}</b></li>
              <li><span>Durata</span><b>{durationMin !== null && durationMin > 0 ? fmtHobbs(durationMin) : "—"}</b></li>
              <li><span>Consumo</span><b>{burn !== null ? `${Math.round(burn * 10) / 10} L` : "—"}</b></li>
            </ul>
            {timeWarnings.map((w) => (
              <div key={w} className="acars-warning">{w}</div>
            ))}
            {finalResult && !finalResult.ok ? <div className="acars-error" role="alert">{finalResult.error}</div> : null}
            {finalResult?.ok && !finalResult.confirmed ? (
              <div className="acars-error" role="alert">
                Il volo resta pianificato: {finalResult.reasons.join(" ")}{" "}
                <Link href={finalResult.flightEditHref as never} className="acars-link">Completa dal logbook</Link>
              </div>
            ) : null}
            {finalResult?.ok && !finalResult.confirmed ? (
              gpxBlock
            ) : !confirmCheck.ok ? (
              <div className="acars-warning">
                Non si può ancora confermare: {confirmCheck.reasons.join(" ")} Se chiudi ora il volo resta pianificato e si completa dal logbook.
              </div>
            ) : null}
            {queue.length > 0 ? (
              <div className="acars-warning">
                Prima di confermare servono la connessione e la sincronizzazione di tutti gli eventi ({queue.length} in coda).
              </div>
            ) : null}
            <div className="acars-summary-actions">
              <button type="button" className="acars-quick" disabled={pending || queue.length > 0} onClick={doFinalize}>
                {confirmArmed ? "Tocca ancora per confermare" : "Conferma e chiudi"}
              </button>
              <button type="button" className="acars-cancel" onClick={() => { setSummary(false); setConfirmArmed(false); setFinalResult(null); }}>
                Indietro
              </button>
            </div>
          </div>
        ) : phase === "PRE" ? (
          <div className="acars-pre">
            <button type="button" className="acars-big" onClick={() => openSheet({ type: "refuel", when: "before" })}>
              Registra rifornimento
            </button>
            <button type="button" className="acars-big acars-big-primary" onClick={() => openSheet({ type: "start" })}>
              Prosegui / Avvia volo
            </button>
          </div>
        ) : (
          <>
            {TIME_ROWS.map((r) => (
              <div key={r.kind} className="acars-row">
                <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "time", kind: r.kind })}>
                  <span>{r.label}</span>
                  <b>{romeHm(data[r.kind]) || "--:--"}{waitingKinds.has(r.kind) ? <> <PendingIcon /></> : null}</b>
                </button>
                <button type="button" className="acars-now" disabled={pending} onClick={() => timeNow(r.kind)}>
                  ADESSO
                </button>
              </div>
            ))}
            <div className="acars-row">
              <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "start" })}>
                <span>Partenza</span>
                <b>{fmtL(data.fuelStartLiters)} · orametro {fmtHobbs(data.hobbsStartMinutes)}{waitingStart ? <> <PendingIcon /></> : null}</b>
              </button>
            </div>
            <div className="acars-row">
              <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "arrival" })}>
                <span>Arrivo</span>
                <b>{fmtL(data.fuelEndLiters)} · orametro {fmtHobbs(data.hobbsEndMinutes)}{waitingEnd ? <> <PendingIcon /></> : null}</b>
              </button>
            </div>
            {data.enRouteLiters ? (
              <div className="acars-row acars-row-info">Rifornito senza taniche: {data.enRouteLiters} L</div>
            ) : null}
            <button type="button" className="acars-big" onClick={() => openSheet({ type: "refuel", when: phase === "ARRIVATO" ? "after" : "before" })}>
              Rifornimento
            </button>
            {phase === "ARRIVATO" ? (
              <button
                type="button"
                className="acars-big"
                disabled={pending}
                onClick={() =>
                  doEvent(
                    () => ({ op: "clearTime", kind: "landingAt" }),
                    () => clearTime(movementId, "landingAt")
                  )
                }
              >
                Ridecolla (tappa successiva)
              </button>
            ) : null}
            {phase === "ARRIVATO" ? (
              <button type="button" className="acars-big acars-big-primary" onClick={() => setSummary(true)}>
                Riepilogo
              </button>
            ) : null}
          </>
        )}
      </section>

      {error ? (
        <div className="acars-error" role="alert">
          {error}
        </div>
      ) : null}

      <footer className="acars-footer">
        <span>Schermo acceso: {wakeOn ? "sì" : "no"}</span>
        <span>
          {!mounted
            ? "\u00a0"
            : lastContactAtIso
            ? `ultimo contatto ${formatClock(new Date(lastContactAtIso))}`
            : "nessun contatto"}
        </span>
      </footer>

      {keypadOpen && inFlight && !reportOff ? (
        <div className="acars-overlay">
          <AcarsKeypad now={nowDate} pending={pending} onConfirm={startTimer} onCancel={() => setKeypadOpen(false)} />
        </div>
      ) : null}


      {sheet
        ? (() => {
            const cfg = sheetFields();
            if (!cfg) return null;
            return (
              <AcarsSheet
                key={`${sheet.type}-${"kind" in sheet ? sheet.kind : ""}-${refuelMode}`}
                title={cfg.title}
                fields={cfg.fields}
                submitLabel={cfg.submit}
                pending={pending}
                error={sheetError}
                modes={cfg.modes}
                mode={refuelMode}
                onModeChange={(m) => setRefuelMode(m === "tanks" ? "tanks" : "own")}
                onSubmit={submitSheet}
                onCancel={closeSheet}
              />
            );
          })()
        : null}

      {level === "due" && remaining !== null ? (
        <div className="acars-due" role="alert">
          <div className="acars-due-title">RIPORTO</div>
          <div className="acars-due-time">{formatCountdown(remaining)}</div>
          {error ? (
            <div className="acars-error" role="alert">
              {error} Se ricarichi la pagina il timer va perso.
            </div>
          ) : null}
          <button type="button" className="acars-due-btn" onClick={quick30} disabled={pending}>
            {quickArmed ? `Tocca ancora per confermare (${DEFAULT_REPORT_MINUTES})` : `Riportato (${DEFAULT_REPORT_MINUTES})`}
          </button>
          <button type="button" className="acars-due-btn acars-due-btn-clear" onClick={clearReport} disabled={pending}>
            {clearArmed ? "Tocca ancora per confermare" : "Nessun riporto"}
          </button>
        </div>
      ) : null}
    </main>
  );
}
