"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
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
  type FinalizeResult,
} from "@/app/acars/actions";
import AcarsGpxBlock from "@/components/acars-gpx-block";
import { AcarsKeypad } from "@/components/acars-keypad";
import { AcarsSheet, type SheetField } from "@/components/acars-sheet";
import { canConfirm, checkTimes, phaseOf, splitHobbs, type AcarsData, type TimeKind } from "@/lib/acars-states";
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
const toNum = (v: string | undefined) => (v === undefined || v === "" ? null : Number(v));

type WakeLockSentinelLike = { release: () => Promise<void>; addEventListener: (t: string, cb: () => void) => void };

export function AcarsPanel(props: Props) {
  const { movementId, registration, takeoffPlace, arrivalPlace, flightDateIso, nextReportAtIso, lastContactAtIso, serverNowIso } = props;
  const router = useRouter();
  const exitAcars = async () => {
    try {
      await dismissAcars(movementId);
    } catch {
      // best effort: ?noacars=1 evita comunque il rientro immediato
    }
    router.push("/logbook?noacars=1");
  };
  const { isCompany, priceNeeded, takeoffAtBase, arrivalAtBase, suggestedHobbsStartMinutes } = props;

  const [data, setData] = useState<AcarsData>(props.initialData);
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

  const run = (fn: () => Promise<{ ok: true; data: AcarsData } | { ok: false; error: string }>, onOk?: () => void) => {
    setSheetError(null);
    startTransition(async () => {
      try {
        const res = await fn();
        if (!res.ok) {
          setSheetError(res.error);
          setError(sheet ? null : res.error);
          return;
        }
        setData(res.data);
        setError(null);
        onOk?.();
      } catch {
        const msg = "Connessione assente o sessione scaduta. Riprova.";
        setSheetError(msg);
        if (!sheet) setError(msg);
      }
    });
  };

  const timeNow = (kind: TimeKind) => run(() => setTime(movementId, kind, "now"));
  const submitHobbs = (h: string | undefined, m: string | undefined) => {
    if ((h ?? "") === "" && (m ?? "") === "") return null;
    return { hours: Number(h || 0), minutes: Number(m || 0) };
  };

  const submitSheet = (values: Record<string, string>) => {
    if (!sheet) return;
    if (sheet.type === "time") {
      run(() => setTime(movementId, sheet.kind, "typed", values.time), closeSheet);
    } else if (sheet.type === "start") {
      run(
        () =>
          saveValues(
            movementId,
            {
              fuelStartLiters: toNum(values.fuel),
              ...(isCompany ? { fuelHangarStartLiters: toNum(values.hangar) } : {}),
              hobbsStart: submitHobbs(values.hobbsH, values.hobbsM),
            },
            true
          ),
        closeSheet
      );
    } else if (sheet.type === "hobbsStart") {
      run(() => saveValues(movementId, { hobbsStart: submitHobbs(values.hobbsH, values.hobbsM) }), closeSheet);
    } else if (sheet.type === "arrival") {
      run(
        () =>
          saveValues(movementId, {
            fuelEndLiters: toNum(values.fuel),
            ...(isCompany ? { fuelHangarEndLiters: toNum(values.hangar) } : {}),
            hobbsEnd: submitHobbs(values.hobbsH, values.hobbsM),
          }),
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
          setData(res.data);
          if (refuelMode === "tanks") setDefaults({ onboard: res.onboardLiters, hangar: res.hangarLiters });
          closeSheet();
        } catch {
          setSheetError("Connessione assente o sessione scaduta. Riprova.");
        }
      });
    }
  };

  const gpxBlock = props.isWorkshop ? null : (
    <AcarsGpxBlock movementId={movementId} flightDateIso={props.flightDateIso} dep={props.takeoffPlace} arr={props.arrivalPlace} />
  );

  const doFinalize = () => {
    if (!confirmArmed) {
      setConfirmArmed(true);
      return;
    }
    startTransition(async () => {
      try {
        setFinalResult(await finalizeFlight(movementId));
      } catch {
        setFinalResult({ ok: false, error: "Connessione assente o sessione scaduta. Riprova." });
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
            <div className="acars-summary-actions">
              <button type="button" className="acars-quick" disabled={pending} onClick={doFinalize}>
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
                  <b>{romeHm(data[r.kind]) || "--:--"}</b>
                </button>
                <button type="button" className="acars-now" disabled={pending} onClick={() => timeNow(r.kind)}>
                  ADESSO
                </button>
              </div>
            ))}
            <div className="acars-row">
              <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "start" })}>
                <span>Partenza</span>
                <b>{fmtL(data.fuelStartLiters)} · orametro {fmtHobbs(data.hobbsStartMinutes)}</b>
              </button>
            </div>
            <div className="acars-row">
              <button type="button" className="acars-row-main" onClick={() => openSheet({ type: "arrival" })}>
                <span>Arrivo</span>
                <b>{fmtL(data.fuelEndLiters)} · orametro {fmtHobbs(data.hobbsEndMinutes)}</b>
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
                onClick={() => run(() => clearTime(movementId, "landingAt"))}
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
