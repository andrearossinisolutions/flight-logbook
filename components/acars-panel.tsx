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
  newLeg,
  saveValues,
  setNextReport,
  setTime,
  syncAcarsEvents,
  takeoffAgain,
  undoLeg,
  type FinalizeResult,
  type ValuesPatch,
} from "@/app/acars/actions";
import AcarsGpxBlock from "@/components/acars-gpx-block";
import { AcarsKeypad } from "@/components/acars-keypad";
import { AcarsSheet, type SheetField } from "@/components/acars-sheet";
import {
  allLegs,
  canConfirm,
  checkLegChain,
  checkTimes,
  flightEnRouteLiters,
  hobbsToMinutes,
  isEngineRunningLeg,
  legLimitError,
  ownRefuelLiters,
  previousInstant,
  resolveTypedTime,
  splitHobbs,
  stateOf,
  takeoffAgain as takeoffAgainLeg,
  type AcarsData,
  type TimeKind,
} from "@/lib/acars-states";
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
  /** Atterraggi previsti dal piano: tappe (escluse quelle di solo sorvolo) più la destinazione. */
  plannedLandings: number;
  takeoffAtBase: boolean;
  arrivalAtBase: boolean;
  suggestedHobbsStartMinutes: number | null;
  initialOnboardLiters: number | null;
  initialHangarLiters: number | null;
};

type Sheet =
  | { type: "start" }
  | { type: "legStart" }
  | { type: "newLeg" }
  | { type: "arrival" }
  | { type: "time"; kind: TimeKind }
  | { type: "refuel"; when: "before" | "after" };

const TIME_ROWS: Array<{ kind: TimeKind; label: string }> = [
  { kind: "engineOn", label: "Engine Start" },
  { kind: "takeoffAt", label: "Take-off" },
  { kind: "landingAt", label: "Landed" },
  { kind: "engineOff", label: "Engine Off" },
];

// Stato corrente -> azione che porta al successivo (pulsante unico) e stato di arrivo.
const NEXT_ACTION: Record<string, { label: string; kind: TimeKind } | undefined> = {
  Departure: { label: "Take-off", kind: "takeoffAt" },
  Enroute: { label: "Landed", kind: "landingAt" },
  Landed: { label: "Engine Off", kind: "engineOff" },
};
const BACK_KIND: Record<string, TimeKind | undefined> = {
  Departure: "engineOn",
  Enroute: "takeoffAt",
  Landed: "landingAt",
  Parking: "engineOff",
};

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
  const st = stateOf(data);
  // Tratta aperta con «Take-off again»: senza Engine Start, il Back dall'Enroute torna al Landed precedente.
  const engineRunning = isEngineRunningLeg(data);
  const [backArmed, setBackArmed] = useState(false);
  const [editTimes, setEditTimes] = useState(false);
  const [tanksArmed, setTanksArmed] = useState(false);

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

  useEffect(() => {
    if (!backArmed) return;
    const id = setTimeout(() => setBackArmed(false), 4000);
    return () => clearTimeout(id);
  }, [backArmed]);

  const openSheet = (next: Sheet) => {
    setSheetError(null);
    setTanksArmed(false);
    if (next.type === "refuel") {
      const atBase = next.when === "before" ? takeoffAtBase : arrivalAtBase;
      setRefuelMode(isCompany && atBase ? "tanks" : "own");
    }
    setSheet(next);
  };
  const closeSheet = () => {
    setSheet(null);
    setSheetError(null);
    setTanksArmed(false);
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
   * Azione che si può accodare (orari, tratte, avvio, carburante, orametro). Con coda vuota va online come sempre; se la rete
   * manca (o la sessione è scaduta) l'evento entra in coda e la vista lo mostra subito. Con coda piena si accoda direttamente,
   * per non perdere l'ordine. `build` risolve l'evento lato client (orari digitati compresi) o restituisce un errore.
   * Ritorna true se l'evento è stato salvato o accodato.
   */
  const execEvent = async (
    build: () => EventSpec | string,
    online: () => Promise<{ ok: true; data: AcarsData } | { ok: false; error: string; code?: string }>
  ): Promise<boolean> => {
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
      nextTryRef.current = 0;
      void syncNow();
      return true;
    };
    if (queueRef.current.length > 0) return enqueue();
    try {
      const res = await online();
      if (!res.ok) {
        if (res.code === "auth") {
          const ok = enqueue();
          if (ok) setAuthBlocked(true);
          return ok;
        }
        setSheetError(res.error);
        setError(sheet ? null : res.error);
        return false;
      }
      setServerData(res.data);
      setError(null);
      return true;
    } catch {
      return enqueue();
    }
  };
  type Step = { build: () => EventSpec | string; online: () => Promise<{ ok: true; data: AcarsData } | { ok: false; error: string; code?: string }> };
  /** Uno o più eventi in sequenza (si ferma al primo che fallisce); `onOk` solo se tutti sono andati. */
  const doEvents = (steps: Step[], onOk?: () => void) => {
    setSheetError(null);
    startTransition(async () => {
      for (const step of steps) {
        if (!(await execEvent(step.build, step.online))) return;
      }
      onOk?.();
    });
  };
  const doEvent = (build: Step["build"], online: Step["online"], onOk?: () => void) => doEvents([{ build, online }], onOk);

  // Orario di un tocco: si prende quando si crea lo Step (uno nuovo a ogni tocco), non in `build`, che senza rete gira solo
  // dopo l'attesa della richiesta fallita.
  const nowIso = () => new Date(Date.now() + offsetRef.current).toISOString();
  const timeNowStep = (kind: TimeKind): Step => {
    const at = nowIso();
    return { build: () => ({ op: "time", kind, at }), online: () => setTime(movementId, kind, "now") };
  };
  const timeNow = (kind: TimeKind) => doEvents([timeNowStep(kind)]);
  const timeTyped = (kind: TimeKind, hhmm: string, onOk: () => void) =>
    doEvent(
      () => {
        // Stessa risoluzione del server (giorno del volo, mezzanotte, non nel futuro), ma sul dispositivo.
        const prevIso = previousInstant(data, kind);
        const r = resolveTypedTime(String(hhmm ?? ""), new Date(flightDateIso), prevIso ? new Date(prevIso) : null, new Date(Date.now() + offsetRef.current));
        return r.ok ? { op: "time", kind, at: r.at.toISOString() } : r.error;
      },
      () => setTime(movementId, kind, "typed", hhmm),
      onOk
    );
  const valuesStep = (patch: ValuesPatch, start: boolean): Step => ({
    build: () => {
        for (const h of [patch.hobbsStart, patch.hobbsEnd]) {
          if (h && hobbsToMinutes(h.hours, h.minutes) === null) return "Orametro: ore intere e minuti da 0 a 59.";
        }
        if (start) {
          const fuel = "fuelStartLiters" in patch ? patch.fuelStartLiters : data.fuelStartLiters;
          if (fuel === null || fuel === undefined) return "Il carburante a bordo alla partenza è obbligatorio.";
        }
        return { op: "values", patch, start };
    },
    online: () => saveValues(movementId, patch, start),
  });
  const valuesEvent = (patch: ValuesPatch, start: boolean, onOk?: () => void) => doEvents([valuesStep(patch, start)], onOk);
  const newLegStep = (fuel: number | null): Step => {
    const legIndex = data.legs.length;
    const at = nowIso();
    return {
      build: () =>
        legLimitError(data) ?? (fuel === null ? "Il carburante a bordo alla partenza è obbligatorio." : { op: "newLeg", legIndex, at, fuelStartLiters: fuel }),
      online: () => newLeg(movementId, legIndex, fuel),
    };
  };
  // Ridecollo a motore acceso (touch and go, stop and go): un tocco, nessun dato da inserire.
  const takeoffAgainNow = () => {
    const legIndex = data.legs.length;
    const at = nowIso();
    doEvent(
      () => legLimitError(data) ?? checkLegChain(takeoffAgainLeg(data, at))[0] ?? { op: "takeoffAgain", legIndex, at },
      () => takeoffAgain(movementId, legIndex)
    );
  };
  // Back (doppio tocco, 4 s): cancella l'ultimo orario della tratta; dall'inizio di una tratta successiva riapre la precedente.
  const goBack = () => {
    const kind = BACK_KIND[st];
    if (!kind) return;
    if (!backArmed) {
      setBackArmed(true);
      return;
    }
    setBackArmed(false);
    if (data.legs.length > 0 && st === (engineRunning ? "Enroute" : "Departure")) {
      const legIndex = data.legs.length - 1;
      doEvent(() => ({ op: "undoLeg", legIndex }), () => undoLeg(movementId, legIndex));
    } else {
      doEvent(() => ({ op: "clearTime", kind }), () => clearTime(movementId, kind));
    }
  };
  const engineStart = () => {
    if (st === "Parking") {
      if (data.fuelEndLiters === null) {
        setError("Arrival fuel is missing: enter the arrival data before Engine Start.");
        openSheet({ type: "arrival" });
        return;
      }
      openSheet({ type: "newLeg" });
    } else if (!data.startedAt) openSheet({ type: "start" });
    else timeNow("engineOn");
  };
  const submitHobbs = (h: string | undefined, m: string | undefined) => {
    if ((h ?? "") === "" && (m ?? "") === "") return null;
    return { hours: Number(h || 0), minutes: Number(m || 0) };
  };

  const submitSheet = (values: Record<string, string>) => {
    if (!sheet) return;
    if (sheet.type === "time") {
      timeTyped(sheet.kind, values.time, closeSheet);
    } else if (sheet.type === "start") {
      const patch: ValuesPatch = {
        fuelStartLiters: toNum(values.fuel),
        ...(isCompany ? { fuelHangarStartLiters: toNum(values.hangar) } : {}),
        hobbsStart: submitHobbs(values.hobbsH, values.hobbsM),
      };
      // Primo Engine Start: dati di partenza (avvio volo) + orario di accensione. Se già avviato sono solo correzioni.
      if (!data.startedAt) doEvents([valuesStep(patch, true), timeNowStep("engineOn")], closeSheet);
      else valuesEvent(patch, false, closeSheet);
    } else if (sheet.type === "legStart") {
      valuesEvent({ fuelStartLiters: toNum(values.fuel) }, false, closeSheet);
    } else if (sheet.type === "newLeg") {
      doEvents([newLegStep(toNum(values.fuel))], closeSheet);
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
      // Taniche a una tappa fuori base: conferma inline (secondo tocco), niente confirm() nativo.
      if (refuelMode === "tanks" && st === "Parking" && (data.legs.length > 0 || !arrivalAtBase) && !tanksArmed) {
        setTanksArmed(true);
        return;
      }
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
      const first = !data.startedAt;
      const fields: SheetField[] = [
        { key: "fuel", label: "A bordo", kind: "int", unit: "L", initial: data.fuelStartLiters !== null ? String(data.fuelStartLiters) : defaults.onboard !== null ? String(Math.round(defaults.onboard)) : "", hint: data.enRouteLiters ? "Prima del rifornimento senza taniche" : undefined },
      ];
      if (isCompany) fields.push({ key: "hangar", label: "Hangar", kind: "int", unit: "L", optional: true, initial: data.fuelHangarStartLiters !== null ? String(data.fuelHangarStartLiters) : defaults.hangar !== null ? String(Math.round(defaults.hangar)) : "" });
      fields.push(...hobbsFields(data.hobbsStartMinutes ?? suggestedHobbsStartMinutes, "Orametro"));
      return { title: first ? "Engine Start" : "Departure data", submit: first ? "Engine Start" : "Salva", fields };
    }
    if (sheet.type === "legStart") {
      return { title: "Departure data", submit: "Salva", fields: [{ key: "fuel", label: "A bordo (partenza)", kind: "int", unit: "L", initial: data.fuelStartLiters !== null ? String(data.fuelStartLiters) : "" }] };
    }
    if (sheet.type === "newLeg") {
      const guess = data.fuelEndLiters !== null ? String(data.fuelEndLiters) : "";
      return {
        title: `Engine Start (leg ${data.legs.length + 2})`,
        submit: "Engine Start",
        fields: [{ key: "fuel", label: "A bordo (partenza)", kind: "int", unit: "L", initial: guess, hint: "Dopo il rifornimento alla tappa" }],
      };
    }
    if (sheet.type === "arrival") {
      const fields: SheetField[] = [
        { key: "fuel", label: "A bordo (arrivo)", kind: "int", unit: "L", initial: data.fuelEndLiters !== null ? String(data.fuelEndLiters) : "", hint: "I rifornimenti fatti dopo aver salvato questo valore non contano nel consumo" },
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
      submit: tanksArmed ? "Yes, use tanks" : "Registra",
      notice: tanksArmed ? "Tanks are normally available only at base. Are you sure?" : undefined,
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
  const legsAll = allLegs(data);
  const landings = legsAll.filter((l) => l.landingAt).length;
  // Orari di una tratta nel riepilogo: dove il motore non è stato spento tra una tratta e l'altra lo si dice.
  const legTimes = (i: number) => {
    const l = legsAll[i];
    const on = i > 0 && legsAll[i - 1].engineOff === null ? "motore acceso" : romeHm(l.engineOn) || "—";
    const off = i < legsAll.length - 1 && l.engineOff === null ? "motore acceso" : romeHm(l.engineOff) || "—";
    return [on, romeHm(l.takeoffAt) || "—", romeHm(l.landingAt) || "—", off].join(" · ");
  };
  // Consumo del volo: primo carburante di partenza + rifornimenti (esterni e da taniche alle tappe) - ultimo di arrivo = somma per tratta.
  const burn = realBurnLiters({ fuelStartLiters: legsAll[0].fuelStartLiters, fuelEnRouteLiters: flightEnRouteLiters(data), fuelEndLiters: data.fuelEndLiters });
  const durationMin = data.hobbsStartMinutes !== null && data.hobbsEndMinutes !== null ? data.hobbsEndMinutes - data.hobbsStartMinutes : null;

  // Cosa è ancora in attesa (solo eventi senza errore definitivo), per l'icona accanto ai valori.
  const waiting = queue.filter((e) => !e.error);
  const waitingKinds = new Set(waiting.flatMap((e) => (e.op === "time" || e.op === "clearTime" ? [e.kind] : [])));
  const waitingLeg = waiting.some((e) => e.op === "newLeg" || e.op === "takeoffAgain" || e.op === "undoLeg");
  const waitingStart = waiting.some((e) => e.op === "values" && (e.start || "fuelStartLiters" in e.patch || "fuelHangarStartLiters" in e.patch || "hobbsStart" in e.patch));
  const waitingEnd = waiting.some((e) => e.op === "values" && ("fuelEndLiters" in e.patch || "fuelHangarEndLiters" in e.patch || "hobbsEnd" in e.patch));
  const eventLabel = (e: QueuedEvent) => {
    if (e.op === "values") return e.start ? "Avvio volo" : "Carburante e orametro";
    if (e.op === "newLeg") return `Engine Start (leg ${e.legIndex + 2})`;
    if (e.op === "takeoffAgain") return `Take-off again (leg ${e.legIndex + 2}) ${romeHm(e.at)}`;
    if (e.op === "undoLeg") return `Back to leg ${e.legIndex + 1}`;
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
              {legsAll.map((l, i) => (
                <li key={i} className="acars-summary-leg">
                  <span>{legsAll.length > 1 ? `Leg ${i + 1}` : "Tratta"}</span>
                  <b>
                    {legTimes(i)}
                    {" | "}
                    {fmtL(l.fuelStartLiters)} → {fmtL(i < data.legs.length ? l.fuelEndLiters : data.fuelEndLiters)}
                    {l.refuelTanksLiters > 0 ? ` | taniche ${l.refuelTanksLiters} L` : ""}
                    {l.refuelOwnLiters > 0 ? ` | esterno ${l.refuelOwnLiters} L` : ""}
                    {(i < data.legs.length ? l.refuelAfterArrivalLiters : data.stopAfterLiters) > 0 ? ` | dopo arrivo ${i < data.legs.length ? l.refuelAfterArrivalLiters : data.stopAfterLiters} L` : ""}
                  </b>
                </li>
              ))}
              <li><span>Atterraggi</span><b>{landings}</b></li>
              <li><span>Rifornimento senza taniche</span><b>{fmtL(ownRefuelLiters(data) > 0 ? ownRefuelLiters(data) : null)}{data.enRoutePricePaid ? ` (${data.enRoutePricePaid.toFixed(2)} euro)` : ""}</b></li>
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
            {/* Qui e non a volo chiuso: dopo la conferma la pagina può passare subito al logbook. */}
            {landings > 0 && landings !== props.plannedLandings ? (
              <div className="acars-warning">
                Atterraggi registrati {landings}, previsti {props.plannedLandings}: dopo la conferma aggiorna tappe e destinazione dal logbook.
              </div>
            ) : null}
            <div className="acars-summary-actions">
              <button type="button" className="acars-quick" disabled={pending || queue.length > 0} onClick={doFinalize}>
                {confirmArmed ? "Tocca ancora per confermare" : "Confirm and close"}
              </button>
              <button type="button" className="acars-cancel" onClick={() => { setSummary(false); setConfirmArmed(false); setFinalResult(null); }}>
                Indietro
              </button>
            </div>
          </div>
        ) : editTimes ? (
          <div className="acars-edit-times">
            <h2>Edit times{data.legs.length > 0 ? ` (leg ${data.legs.length + 1})` : ""}</h2>
            {TIME_ROWS.filter((r) => !(engineRunning && r.kind === "engineOn")).map((r) => (
              <div key={r.kind} className="acars-row">
                <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "time", kind: r.kind })}>
                  <span>{r.label}</span>
                  <b>{romeHm(data[r.kind]) || "--:--"}{waitingKinds.has(r.kind) ? <> <PendingIcon /></> : null}</b>
                </button>
              </div>
            ))}
            <button type="button" className="acars-cancel" onClick={() => setEditTimes(false)}>Back</button>
          </div>
        ) : (
          <>
            <div className="acars-state" aria-live="polite">
              <span className="acars-state-label">{st}</span>
              {data.legs.length > 0 ? <span className="acars-state-leg">Leg {data.legs.length + 1}</span> : null}
              {waitingKinds.size > 0 || waitingLeg ? <PendingIcon /> : null}
            </div>
            {queue.length > 0 && (st === "Preflight" || st === "Parking") ? (
              <div className="acars-row acars-row-info">Sync pending events first (refuel needs the server).</div>
            ) : null}
            {st === "Preflight" ? (
              <>
                <button type="button" className="acars-big" disabled={queue.length > 0} onClick={() => openSheet({ type: "refuel", when: "before" })}>
                  Rifornimento
                </button>
                <button type="button" className="acars-big acars-big-primary" disabled={pending} onClick={engineStart}>
                  Engine Start
                </button>
              </>
            ) : null}
            {NEXT_ACTION[st] ? (
              <button type="button" className="acars-big acars-big-primary" disabled={pending} onClick={() => timeNow(NEXT_ACTION[st]!.kind)}>
                {NEXT_ACTION[st]!.label}
              </button>
            ) : null}
            {st === "Landed" ? (
              <button type="button" className="acars-big" disabled={pending} onClick={takeoffAgainNow}>
                Take-off again
              </button>
            ) : null}
            {st === "Parking" ? (
              <>
                <button type="button" className="acars-big acars-big-primary" disabled={pending} onClick={engineStart}>
                  Engine Start
                </button>
                <button type="button" className="acars-big" disabled={queue.length > 0} onClick={() => openSheet({ type: "refuel", when: "after" })}>
                  Rifornimento
                </button>
                <button type="button" className="acars-big" onClick={() => setSummary(true)}>
                  Confirm and close
                </button>
              </>
            ) : null}
            {st === "Departure" ? (
              <div className="acars-row">
                <button type="button" className="acars-row-main" onClick={() => openSheet({ type: data.legs.length > 0 ? "legStart" : "start" })}>
                  <span>Departure data</span>
                  <b>{fmtL(data.fuelStartLiters)}{data.legs.length === 0 ? ` · orametro ${fmtHobbs(data.hobbsStartMinutes)}` : ""}{waitingStart ? <> <PendingIcon /></> : null}</b>
                </button>
              </div>
            ) : null}
            {st === "Landed" || st === "Parking" ? (
              <div className="acars-row">
                <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "arrival" })}>
                  <span>Arrival data</span>
                  <b>{fmtL(data.fuelEndLiters)} · orametro {fmtHobbs(data.hobbsEndMinutes)}{waitingEnd ? <> <PendingIcon /></> : null}</b>
                </button>
              </div>
            ) : null}
            {ownRefuelLiters(data) > 0 ? (
              <div className="acars-row acars-row-info">Rifornito senza taniche: {ownRefuelLiters(data)} L</div>
            ) : null}
            {st !== "Preflight" || data.startedAt ? (
              <div className="acars-row acars-row-small">
                {BACK_KIND[st] ? (
                  <button type="button" className="acars-cancel acars-small-btn" disabled={pending} onClick={goBack}>
                    {backArmed ? "Tap again to confirm" : "Back"}
                  </button>
                ) : null}
                <button type="button" className="acars-cancel acars-small-btn" onClick={() => setEditTimes(true)}>
                  Edit times
                </button>
              </div>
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
                notice={cfg.notice}
                mode={refuelMode}
                onModeChange={(m) => {
                  setTanksArmed(false);
                  setRefuelMode(m === "tanks" ? "tanks" : "own");
                }}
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
