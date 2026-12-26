"use client";

import { CopyArrowIcon } from "@/components/icons";
import Link from "next/link";
import { SubmitButton } from "./submit-button";
import { CapNotices, MismatchPanel, useCapFix } from "./liters-notices";
import {
  defaultWarmupMinutesForDate,
  formatDateTimeInput,
  minutesToHoursMinutes,
} from "@/lib/utils";
import { useMemo, useState, useEffect, useRef, useTransition, type ChangeEvent } from "react";
import { unstable_rethrow } from "next/navigation";
import type { FlightFormValues } from "@/lib/flight-form";
import { extractGpxTimeRange, parseGpxTrackPoints } from "@/lib/gpx";
import { gpxTotalSizeError, MAX_GPX_FILE_BYTES } from "@/lib/flight-gpx";
import GpxUploadPreview from "@/components/gpx-upload-preview";
import { deleteFlightGpx, getFlightGpxContent } from "@/app/acars/actions";
import {
  MAX_TECHNICAL_LITERS,
  companyFlightCost,
  formatLiters,
  hasInconsistentFuel,
  realBurnLiters,
  suggestedFuelExpense,
  tanksLimit,
} from "@/lib/fuel";

type FlightFormProps = {
  mode: "create" | "edit";
  action: (formData: FormData) => void | Promise<void>;
  currentBalance: number;
  totalFlightMinutes: number;
  dateBipoExam: Date | null;
  initialValues?: Partial<FlightFormValues>;
  movementId?: string;
  bookingId?: string;
  bookingWindow?: { startTime: string; endTime: string };
  submitLabel?: string;
  partnershipAircrafts?: Array<{
    id: string;
    registration: string;
    type: string;
    hourlyFuelCost: number;
    hourlyMaintCost: number;
    hourlyEngineFund: number;
    tankCapacityLiters: number;
    hangarCapacityLiters: number;
    fuelPricePerLiter: number;
    disableSharedFund: boolean;
    partnershipId?: string;
  }>;
  /** Soci scelti come pilota, per le società in cui l'utente è admin (solo creazione). */
  pilotOptions?: Array<{ partnershipId: string; members: Array<{ id: string; name: string }> }>;
  currentUserId?: string;
  /** Prezzo carburante salvato nel volo in modifica (snapshot €/L), se presente. */
  existingFuelPrice?: number | null;
  /** Importo della transazione di rifornimento collegata al volo in modifica, se esiste. */
  existingFuelExpense?: number | null;
  rentalAircrafts?: Array<{
    id: string;
    registration: string;
    type: string;
    hourlyCost: number;
  }>;
  visitedPlaces?: string[];
  backTo?: string;
  existingGpxFiles?: Array<{ id: string; name: string; size?: number }>;
  /** Solo il proprietario del volo può eliminare i GPX già caricati */
  canDeleteGpx?: boolean;
  /** Presente se il volo può essere salvato senza data in «Prossimamente». */
  ideaOption?: {
    action: (formData: FormData) => Promise<{ error?: string; confirm?: string; bookingId?: string }>;
    ideaId?: string;
    checked: boolean;
    /** Programmazione di un volo «Prossimamente»: la data non va precompilata. */
    dateToChoose: boolean;
    weekdays: number[];
    dayPart: string;
    stopMinutes: string;
    validUntil: string;
  };
};

function buildInitialValues(
  initialValues?: Partial<FlightFormValues>
): FlightFormValues {
  const defaultDate = initialValues?.date ?? new Date();

  return {
    date: initialValues?.date ?? formatDateTimeInput(new Date()),
    isDraft: initialValues?.isDraft ?? false,
    inputMode: initialValues?.inputMode ?? "HOBBS",
    routeMode: initialValues?.routeMode ?? "SINGLE",
    aircraftRegistration: initialValues?.aircraftRegistration ?? "I-4150",
    aircraftType: initialValues?.aircraftType ?? "P92",
    takeoffPlace: initialValues?.takeoffPlace ?? "",
    arrivalPlace: initialValues?.arrivalPlace ?? "",
    intermediatePlaces: initialValues?.intermediatePlaces ?? "",
    overflightPlaces: initialValues?.overflightPlaces ?? "",
    intermediateTimes: initialValues?.intermediateTimes ?? "",
    engineOn: initialValues?.engineOn ?? "",
    engineOff: initialValues?.engineOff ?? "",
    takeoffAt: initialValues?.takeoffAt ?? "",
    landingAt: initialValues?.landingAt ?? "",
    passengerName: initialValues?.passengerName ?? "",
    instructorName: initialValues?.instructorName ?? "",
    instructorMinutes: initialValues?.instructorMinutes ?? "",
    hobbsStartHours: initialValues?.hobbsStartHours ?? "",
    hobbsStartMinutes: initialValues?.hobbsStartMinutes ?? "",
    hobbsEndHours: initialValues?.hobbsEndHours ?? "",
    hobbsEndMinutes: initialValues?.hobbsEndMinutes ?? "",
    manualHours: initialValues?.manualHours ?? "",
    manualMinutes: initialValues?.manualMinutes ?? "",
    warmupMinutes:
      initialValues?.warmupMinutes ??
      String(defaultWarmupMinutesForDate(defaultDate)),
    rentalRateApplied: initialValues?.rentalRateApplied ?? "150",
    instructorRateApplied: initialValues?.instructorRateApplied ?? "80",
    notes: initialValues?.notes ?? "",
    fuelStartLiters: initialValues?.fuelStartLiters ?? "",
    fuelEnRouteLiters: initialValues?.fuelEnRouteLiters ?? "",
    fuelEndLiters: initialValues?.fuelEndLiters ?? "",
    fuelHangarLiters: initialValues?.fuelHangarLiters ?? "",
    isWorkshop: initialValues?.isWorkshop ?? false,
  };
}

/** Numero dal campo litri: vuoto/non valido/negativo = null (mai 0). */
// Invio dentro un input non deve inviare il form del volo (si salva solo col pulsante).
// Textarea, button e select non vengono toccati. Nel blocco tappe sposta il focus al campo successivo.
function formEnterGuard(e: React.KeyboardEvent<HTMLFormElement>) {
  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
  const t = e.target as HTMLElement;
  if (!(t instanceof HTMLInputElement)) return;
  if (t.type === "submit" || t.type === "button" || t.type === "reset") return;
  e.preventDefault();
  const container = t.closest("[data-tappa]");
  if (!container) return;
  const fields = Array.from(
    container.querySelectorAll<HTMLInputElement>('input[type="text"], input[type="datetime-local"]')
  );
  const i = fields.indexOf(t);
  if (i >= 0 && i < fields.length - 1) fields[i + 1].focus();
}

function parseLitersField(value: string): number | null {
  const text = value.trim().replace(",", ".");
  if (text === "") return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export default function FlightForm({
  mode,
  action,
  currentBalance,
  totalFlightMinutes,
  dateBipoExam,
  initialValues,
  movementId,
  bookingId,
  bookingWindow,
  partnershipAircrafts = [],
  pilotOptions = [],
  currentUserId = "",
  existingFuelPrice = null,
  existingFuelExpense = null,
  rentalAircrafts = [],
  visitedPlaces = [],
  backTo,
  existingGpxFiles = [],
  canDeleteGpx = false,
  ideaOption,
}: FlightFormProps) {
  const initial = buildInitialValues(initialValues);

  const initialDate = new Date(initial.date);
  const initialIsTodayOrPastDateTime =
    !Number.isNaN(initialDate.getTime()) && initialDate <= new Date();
  const shouldAutoConfirmDraftFlight =
    mode === "edit" && initial.isDraft && initialIsTodayOrPastDateTime;

  const initialInsertMode: "PAST" | "FUTURE" =
    shouldAutoConfirmDraftFlight ? "PAST" : initial.isDraft ? "FUTURE" : "PAST";

  const [insertMode, setInsertMode] = useState<"PAST" | "FUTURE">(initialInsertMode);
  const [inputMode, setInputMode] = useState<"HOBBS" | "MANUAL">(
    shouldAutoConfirmDraftFlight
      ? "HOBBS"
      : initialInsertMode === "FUTURE"
        ? "MANUAL"
        : initial.inputMode
  );
  const [routeMode, setRouteMode] = useState<"SINGLE" | "DOUBLE">(initial.routeMode);

  const [date, setDate] = useState(ideaOption?.dateToChoose ? "" : initial.date);

  const [ideaChecked, setIdeaChecked] = useState(ideaOption?.checked ?? false);
  const [ideaWeekdays, setIdeaWeekdays] = useState<number[]>(ideaOption?.weekdays ?? [6, 7]);
  const [ideaDayPart, setIdeaDayPart] = useState(ideaOption?.dayPart ?? "ANY");
  const [ideaStopMinutes, setIdeaStopMinutes] = useState(ideaOption?.stopMinutes ?? "60");
  const [ideaValidUntil, setIdeaValidUntil] = useState(ideaOption?.validUntil ?? "");
  const [ideaError, setIdeaError] = useState<string | null>(null);
  const [ideaPending, startIdeaTransition] = useTransition();
  const [aircraftRegistration, setAircraftRegistration] = useState(initial.aircraftRegistration);
  const [aircraftType, setAircraftType] = useState(initial.aircraftType);
  const [takeoffPlace, setTakeoffPlace] = useState(initial.takeoffPlace);
  const [arrivalPlace, setArrivalPlace] = useState(initial.arrivalPlace);
  const [engineOn, setEngineOn] = useState(initial.engineOn);
  const [engineOff, setEngineOff] = useState(initial.engineOff);
  const [takeoffAt, setTakeoffAt] = useState(initial.takeoffAt);
  const [landingAt, setLandingAt] = useState(initial.landingAt);

  const [rentalRate, setRentalRate] = useState(initial.rentalRateApplied);
  const [instructorRate, setInstructorRate] = useState(initial.instructorRateApplied);

  const [passengerName, setPassengerName] = useState(initial.passengerName);

  const [instructorName, setInstructorName] = useState(initial.instructorName);
  const [instructorMinutes, setInstructorMinutes] = useState(initial.instructorMinutes);

  const [hobbsStartHours, setHobbsStartHours] = useState(initial.hobbsStartHours);
  const [hobbsStartMinutes, setHobbsStartMinutes] = useState(initial.hobbsStartMinutes);
  const [hobbsEndHours, setHobbsEndHours] = useState(initial.hobbsEndHours);
  const [hobbsEndMinutes, setHobbsEndMinutes] = useState(initial.hobbsEndMinutes);

  const [manualHours, setManualHours] = useState(initial.manualHours);
  const [manualMinutes, setManualMinutes] = useState(initial.manualMinutes);

  const [warmupMinutes, setWarmupMinutes] = useState(initial.warmupMinutes);
  const [notes, setNotes] = useState(initial.notes);

  const [fuelStart, setFuelStart] = useState(initial.fuelStartLiters);
  const [fuelEnRoute, setFuelEnRoute] = useState(initial.fuelEnRouteLiters);
  const [fuelEnd, setFuelEnd] = useState(initial.fuelEndLiters);
  const [fuelHangar, setFuelHangar] = useState(initial.fuelHangarLiters);
  const [isWorkshop, setIsWorkshop] = useState(initial.isWorkshop);
  const capFix = useCapFix();
  const [arrivalDismissed, setArrivalDismissed] = useState<string | null>(null);
  const [addFuelExpense, setAddFuelExpense] = useState(
    mode === "edit" ? existingFuelExpense !== null : true
  );
  const [fuelExpenseAmount, setFuelExpenseAmount] = useState(
    existingFuelExpense !== null ? existingFuelExpense.toFixed(2) : ""
  );
  const [fuelExpenseTouched, setFuelExpenseTouched] = useState(existingFuelExpense !== null);

  const [gpxFileNames, setGpxFileNames] = useState<string[]>([]);
  const [gpxError, setGpxError] = useState<string | null>(null);
  const gpxInputRef = useRef<HTMLInputElement>(null);
  const [gpxPreviewFiles, setGpxPreviewFiles] = useState<File[] | null>(null);
  const [existingGpx, setExistingGpx] = useState(existingGpxFiles);
  const [gpxDeleteArmed, setGpxDeleteArmed] = useState<string | null>(null);
  const [gpxDeleting, setGpxDeleting] = useState(false);
  const [viewGpx, setViewGpx] = useState<File[] | null>(null);
  const [viewLoadingId, setViewLoadingId] = useState<string | null>(null);

  const [tappe, setTappe] = useState<string[]>(() => {
    if (initialValues?.intermediatePlaces) {
      return initialValues.intermediatePlaces.split(",").map(s => s.trim()).filter(Boolean);
    }
    return [];
  });

  // Indici delle tappe che sono solo sorvolo (default: atterraggio)
  const [overflights, setOverflights] = useState<number[]>(() => {
    if (!initialValues?.intermediatePlaces || !initialValues.overflightPlaces) return [];
    const overflightNames = initialValues.overflightPlaces
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const result: number[] = [];
    initialValues.intermediatePlaces
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((name, idx) => {
        if (overflightNames.includes(name.toUpperCase())) result.push(idx);
      });
    return result;
  });

  // Orari pianificati di ripartenza (datetime-local, "" = non impostato), in parallelo a tappe
  const [tappeTimes, setTappeTimes] = useState<string[]>(() => {
    const count = tappe.length;
    let saved: unknown = [];
    try {
      saved = initialValues?.intermediateTimes ? JSON.parse(initialValues.intermediateTimes) : [];
    } catch {
      saved = [];
    }
    return Array.from({ length: count }, (_, i) =>
      Array.isArray(saved) && typeof saved[i] === "string" ? saved[i] : ""
    );
  });

  const overflightPlacesValue = tappe
    .map((t, i) => (overflights.includes(i) ? t.trim() : ""))
    .filter((t) => t !== "")
    .join(",");

  const lastFetchedRegistrationRef = useRef("");

  const manualDurationTouchedRef = useRef(
    Boolean(initial.manualHours || initial.manualMinutes)
  );
  const lastFetchedRouteRef = useRef("");
  const routeFetchSeqRef = useRef(0);

  // Alla selezione si apre l'anteprima: i file restano nell'input solo dopo la conferma.
  function handleGpxFilesChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    setGpxFileNames([]);
    setGpxError(null);
    if (files.length === 0) return;
    setGpxPreviewFiles(files);
  }

  function cancelGpxPreview() {
    setGpxPreviewFiles(null);
    setGpxFileNames([]);
    setGpxError(null);
    if (gpxInputRef.current) gpxInputRef.current.value = "";
  }

  async function confirmGpxPreview(kept: File[]) {
    setGpxPreviewFiles(null);
    // Controllo bloccante: file non validi o troppo pesanti non arrivano all'input (il server resta rete di sicurezza).
    let blocking: string | null = gpxTotalSizeError(kept);
    for (const f of kept) {
      if (blocking) break;
      if (!/\.gpx$/i.test(f.name) || f.size > MAX_GPX_FILE_BYTES) blocking = `«${f.name}»: file non valido o troppo grande.`;
      else if (parseGpxTrackPoints(await f.text()).length === 0) blocking = `«${f.name}»: nessun punto con coordinate.`;
    }
    if (blocking) {
      if (gpxInputRef.current) gpxInputRef.current.value = "";
      setGpxFileNames([]);
      setGpxError(blocking);
      return;
    }
    if (gpxInputRef.current) {
      const dt = new DataTransfer();
      kept.forEach((f) => dt.items.add(f));
      gpxInputRef.current.files = dt.files;
    }
    await applyGpxFiles(kept);
  }

  async function viewExistingGpx(id: string) {
    setViewLoadingId(id);
    setGpxError(null);
    try {
      const res = await getFlightGpxContent(id);
      if (res.ok) setViewGpx([new File([res.content], res.name, { type: "application/gpx+xml" })]);
      else setGpxError(res.error);
    } catch {
      setGpxError("Connessione assente o sessione scaduta. Riprova.");
    } finally {
      setViewLoadingId(null);
    }
  }

  async function removeExistingGpx(id: string) {
    if (gpxDeleteArmed !== id) {
      setGpxDeleteArmed(id);
      window.setTimeout(() => setGpxDeleteArmed((a) => (a === id ? null : a)), 4000);
      return;
    }
    setGpxDeleteArmed(null);
    setGpxDeleting(true);
    try {
      const res = await deleteFlightGpx(id);
      if (res.ok) setExistingGpx((cur) => cur.filter((f) => f.id !== id));
      else setGpxError(res.error ?? "Eliminazione non riuscita.");
    } catch {
      setGpxError("Connessione assente o sessione scaduta. Riprova.");
    } finally {
      setGpxDeleting(false);
    }
  }

  async function applyGpxFiles(files: File[]) {
    setGpxFileNames(files.map((f) => f.name));
    setGpxError(null);

    if (files.length === 0) return;

    try {
      const range = await extractGpxTimeRange(files);
      if (!range) {
        setGpxError("Nessun orario trovato nei file GPX caricati.");
        return;
      }

      const totalMinutes = Math.max(0, Math.round(range.durationMs / 60000));

      const hobbsStartTotal = Number(hobbsStartHours || 0) * 60 + Number(hobbsStartMinutes || 0);
      const hobbsEndTotal = Number(hobbsEndHours || 0) * 60 + Number(hobbsEndMinutes || 0);
      const hobbsAlreadyEntered =
        inputMode === "HOBBS" && hobbsEndTotal > hobbsStartTotal;

      setInsertMode("PAST");
      setDate(formatDateTimeInput(range.start));

      if (!hobbsAlreadyEntered) {
        setInputMode("MANUAL");
        manualDurationTouchedRef.current = true;
        setManualHours(String(Math.floor(totalMinutes / 60)));
        setManualMinutes(String(totalMinutes % 60));
      }
    } catch (err) {
      console.error("Failed to parse GPX files:", err);
      setGpxError("Impossibile leggere i file GPX caricati.");
    }
  }

  useEffect(() => {
    if (insertMode !== "FUTURE") {
      lastFetchedRouteRef.current = "";
      return;
    }

    if (manualDurationTouchedRef.current) {
      return;
    }

    if (!takeoffPlace.trim() || !arrivalPlace.trim()) {
      return;
    }

    const tappeKey = tappe.map((t) => t.trim().toUpperCase()).filter(Boolean).join(",");
    const routeKey = `${takeoffPlace.trim().toUpperCase()}|${arrivalPlace.trim().toUpperCase()}|${tappeKey}`;

    if (routeKey === lastFetchedRouteRef.current) {
      return;
    }

    let active = true;
    const requestId = ++routeFetchSeqRef.current;

    async function fetchLastByRoute() {
      try {
        const params = new URLSearchParams({
          takeoffPlace,
          arrivalPlace,
          intermediatePlaces: tappe.filter((t) => t.trim() !== "").join(","),
        });
        const res = await fetch(`/api/movements/flight/last-by-route?${params.toString()}`);
        if (!res.ok || !active || requestId !== routeFetchSeqRef.current) return;
        const data = await res.json();
        if (!active || requestId !== routeFetchSeqRef.current) return;

        lastFetchedRouteRef.current = routeKey;

        if (manualDurationTouchedRef.current) return;

        if (data.lastFlight) {
          const warmup = defaultWarmupMinutesForDate(date);
          const netMinutes = Math.max(0, data.lastFlight.durationMinutes - warmup);
          const hours = Math.floor(netMinutes / 60);
          const minutes = netMinutes % 60;
          setManualHours(String(hours));
          setManualMinutes(String(minutes));
        }
      } catch (err) {
        console.error("Failed to fetch last flight for route:", err);
      }
    }

    const timeoutId = setTimeout(fetchLastByRoute, 350);

    return () => {
      active = false;
      clearTimeout(timeoutId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeoffPlace, arrivalPlace, tappe, insertMode, date]);

  useEffect(() => {
    if (
      mode !== "create" ||
      insertMode !== "PAST" ||
      inputMode !== "HOBBS" ||
      !aircraftRegistration.trim()
    ) {
      return;
    }

    if (aircraftRegistration.toUpperCase() === lastFetchedRegistrationRef.current) {
      return;
    }

    let active = true;

    async function fetchLastHobbs() {
      try {
        const res = await fetch(
          `/api/aircraft/last-hobbs?registration=${encodeURIComponent(aircraftRegistration)}`
        );
        if (!res.ok) return;
        const data = await res.json();
        if (!active) return;

        lastFetchedRegistrationRef.current = aircraftRegistration.toUpperCase();

        if (
          data.lastFlight &&
          data.lastFlight.inputMode === "HOBBS" &&
          data.lastFlight.hobbsEndMinutes !== null
        ) {
          const totalMinutes = data.lastFlight.hobbsEndMinutes;
          const hours = Math.floor(totalMinutes / 60);
          const minutes = totalMinutes % 60;
          setHobbsStartHours(String(hours));
          setHobbsStartMinutes(String(minutes));
        } else {
          setHobbsStartHours("");
          setHobbsStartMinutes("");
        }
      } catch (err) {
        console.error("Failed to fetch last hobbs:", err);
      }
    }

    fetchLastHobbs();

    return () => {
      active = false;
    };
  }, [aircraftRegistration, insertMode, inputMode, mode]);

  const durationMinutes = useMemo(() => {
    if (inputMode === "HOBBS") {
      const sh = Number(hobbsStartHours || 0);
      const sm = Number(hobbsStartMinutes || 0);
      const eh = Number(hobbsEndHours || 0);
      const em = Number(hobbsEndMinutes || 0);

      const base =
        Math.max(0, eh * 60 + em - (sh * 60 + sm)) +
        (insertMode === "FUTURE" ? Number(warmupMinutes || 0) : 0);

      return routeMode === "DOUBLE" ? base * 2 : base;
    }

    const base =
      Number(manualHours || 0) * 60 +
      Number(manualMinutes || 0) +
      (insertMode === "FUTURE" ? Number(warmupMinutes || 0) : 0);

    return routeMode === "DOUBLE" ? base * 2 : base;
  }, [
    hobbsEndHours,
    hobbsEndMinutes,
    hobbsStartHours,
    hobbsStartMinutes,
    inputMode,
    insertMode,
    manualHours,
    manualMinutes,
    routeMode,
    warmupMinutes,
  ]);

  const rentalRateNumber = Number(rentalRate || 0);
  const instructorRateNumber = Number(instructorRate || 0);
  const instructorMinutesNumber = Number(instructorMinutes || 0);

  const isPartnershipAircraft = useMemo(() => {
    return partnershipAircrafts.find(a => a.registration === aircraftRegistration);
  }, [partnershipAircrafts, aircraftRegistration]);

  // «Volo di»: solo in creazione, con aereo di società di cui l'utente è admin; predefinito = l'utente stesso.
  const [pilotUserId, setPilotUserId] = useState(currentUserId);
  const pilotChoices =
    mode === "create" && isPartnershipAircraft?.partnershipId
      ? pilotOptions.find(o => o.partnershipId === isPartnershipAircraft.partnershipId)?.members ?? null
      : null;
  useEffect(() => {
    setPilotUserId(currentUserId);
  }, [isPartnershipAircraft?.id, currentUserId]);

  // «Prossimamente»: solo in pianificazione e per un volo proprio.
  const ideaAvailable =
    !!ideaOption && insertMode === "FUTURE" && (!pilotChoices || pilotUserId === currentUserId);
  const ideaActive = ideaAvailable && ideaChecked;
  const hasStopField =
    routeMode === "DOUBLE" || tappe.some((t, i) => t.trim() !== "" && !overflights.includes(i));

  function saveAsIdea(data: FormData) {
    startIdeaTransition(async () => {
      try {
        let result = await ideaOption!.action(data);
        // Se la prenotazione cambia tra una chiamata e l'altra, la conferma viene richiesta di nuovo.
        while (result?.confirm && window.confirm(result.confirm)) {
          data.set("confirmBookingId", result.bookingId ?? "");
          result = await ideaOption!.action(data);
        }
        setIdeaError(result?.error ?? null);
      } catch (err) {
        unstable_rethrow(err);
        setIdeaError("Connessione assente o sessione scaduta. Riprova.");
      }
    });
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    if (!ideaActive) return;
    e.preventDefault();
    setIdeaError(null);
    saveAsIdea(new FormData(e.currentTarget));
  }

  // Volo officina: solo con aereo di società; volo locale, costo a carico di tutti i soci
  const workshopActive = isWorkshop && !!isPartnershipAircraft && !ideaActive;

  const hasLinkedBooking = !!bookingId;

  function computeDefaultBookingStart(dateValue: string) {
    const d = new Date(dateValue);
    if (Number.isNaN(d.getTime())) return "";
    d.setMinutes(d.getMinutes() - 60);
    return formatDateTimeInput(d);
  }

  function computeDefaultBookingEnd(dateValue: string, durationMin: number) {
    const d = new Date(dateValue);
    if (Number.isNaN(d.getTime())) return "";
    d.setMinutes(d.getMinutes() + durationMin + 60);
    return formatDateTimeInput(d);
  }

  function computeAllDayRange(dateValue: string) {
    const d = new Date(dateValue);
    if (Number.isNaN(d.getTime())) return { start: "", end: "" };
    const start = new Date(d);
    start.setHours(0, 0, 0, 0);
    const end = new Date(d);
    end.setHours(23, 59, 0, 0);
    return { start: formatDateTimeInput(start), end: formatDateTimeInput(end) };
  }

  function isAllDayWindow(startValue: string, endValue: string) {
    if (!startValue || !endValue) return false;
    return startValue.endsWith("T00:00") && endValue.endsWith("T23:59");
  }

  const [addBookingChecked, setAddBookingChecked] = useState(true);
  const [bookingAllDay, setBookingAllDay] = useState(
    bookingWindow ? isAllDayWindow(bookingWindow.startTime, bookingWindow.endTime) : false
  );
  const [bookingStartTouched, setBookingStartTouched] = useState(false);
  const [bookingEndTouched, setBookingEndTouched] = useState(false);
  const [bookingStartTime, setBookingStartTime] = useState(
    bookingWindow?.startTime ?? computeDefaultBookingStart(initial.date)
  );
  const [bookingEndTime, setBookingEndTime] = useState(
    bookingWindow?.endTime ?? computeDefaultBookingEnd(initial.date, 0)
  );

  const bookingSectionChecked =
    insertMode === "FUTURE" && !ideaActive && (hasLinkedBooking ? true : addBookingChecked);

  useEffect(() => {
    if (!bookingAllDay) return;
    const { start, end } = computeAllDayRange(date);
    setBookingStartTime(start);
    setBookingEndTime(end);
  }, [bookingAllDay, date]);

  useEffect(() => {
    if (bookingAllDay || bookingStartTouched || hasLinkedBooking) return;
    setBookingStartTime(computeDefaultBookingStart(date));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, bookingAllDay, bookingStartTouched, hasLinkedBooking]);

  useEffect(() => {
    if (bookingAllDay || bookingEndTouched || hasLinkedBooking) return;
    setBookingEndTime(computeDefaultBookingEnd(date, durationMinutes));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, durationMinutes, bookingAllDay, bookingEndTouched, hasLinkedBooking]);

  const [bookingOverlap, setBookingOverlap] = useState<{
    startTime: string;
    endTime: string;
    notes: string | null;
    userName: string;
  } | null>(null);

  useEffect(() => {
    if (!bookingSectionChecked || !isPartnershipAircraft || !bookingStartTime || !bookingEndTime) {
      setBookingOverlap(null);
      return;
    }

    let active = true;
    const timeoutId = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          aircraftId: isPartnershipAircraft.id,
          start: bookingStartTime,
          end: bookingEndTime,
        });
        if (bookingId) {
          params.set("excludeBookingId", bookingId);
        }
        const res = await fetch(`/api/partnership-bookings/check-overlap?${params.toString()}`);
        if (!res.ok || !active) return;
        const data = await res.json();
        if (!active) return;
        setBookingOverlap(data.overlapping ?? null);
      } catch (err) {
        console.error("Failed to check booking overlap:", err);
      }
    }, 400);

    return () => {
      active = false;
      clearTimeout(timeoutId);
    };
  }, [bookingSectionChecked, isPartnershipAircraft, bookingStartTime, bookingEndTime, bookingId]);

  const configuredRentalAircraft = useMemo(() => {
    return rentalAircrafts.find(a => a.registration === aircraftRegistration);
  }, [rentalAircrafts, aircraftRegistration]);

  const effectiveRentalRate = isPartnershipAircraft
    ? (isPartnershipAircraft.hourlyFuelCost + isPartnershipAircraft.hourlyMaintCost + isPartnershipAircraft.hourlyEngineFund)
    : rentalRateNumber;

  const isTodayOrPastDateTime = useMemo(() => {
    const parsedDate = new Date(date);

    if (Number.isNaN(parsedDate.getTime())) {
      return false;
    }

    return parsedDate <= new Date();
  }, [date]);

  const fuelLiters = useMemo(
    () => ({
      fuelStartLiters: parseLitersField(fuelStart),
      fuelEnRouteLiters: workshopActive ? null : parseLitersField(fuelEnRoute),
      fuelEndLiters: parseLitersField(fuelEnd),
    }),
    [fuelStart, fuelEnRoute, fuelEnd, workshopActive]
  );
  const fuelBurn = insertMode === "PAST" ? realBurnLiters(fuelLiters) : null;
  const fuelInconsistent = insertMode === "PAST" && hasInconsistentFuel(fuelLiters);
  const fuelMax =
    isPartnershipAircraft && isPartnershipAircraft.tankCapacityLiters > 0
      ? isPartnershipAircraft.tankCapacityLiters
      : MAX_TECHNICAL_LITERS;
  const fuelArrivalTooHigh =
    fuelLiters.fuelStartLiters !== null &&
    fuelLiters.fuelEndLiters !== null &&
    fuelLiters.fuelEndLiters > fuelLiters.fuelStartLiters + (fuelLiters.fuelEnRouteLiters ?? 0);

  // Scorciatoie opzionali (mai riscrive la rotta): partenza = arrivo - rotta, oppure arrivo = partenza + rotta
  const arrivalKey = `${fuelStart}|${fuelEnRoute}|${fuelEnd}`;
  const arrivalFixStart =
    fuelArrivalTooHigh && fuelLiters.fuelEndLiters !== null
      ? Math.round((fuelLiters.fuelEndLiters - (fuelLiters.fuelEnRouteLiters ?? 0)) * 10) / 10
      : null;
  const arrivalFixEnd =
    fuelArrivalTooHigh && fuelLiters.fuelStartLiters !== null
      ? Math.round((fuelLiters.fuelStartLiters + (fuelLiters.fuelEnRouteLiters ?? 0)) * 10) / 10
      : null;

  const showFuelExpense =
    insertMode === "PAST" &&
    !workshopActive &&
    !!isPartnershipAircraft &&
    isPartnershipAircraft.disableSharedFund &&
    (fuelLiters.fuelEnRouteLiters ?? 0) > 0;
  const suggestedExpense = suggestedFuelExpense(
    fuelLiters.fuelEnRouteLiters,
    isPartnershipAircraft?.fuelPricePerLiter
  );
  useEffect(() => {
    if (!fuelExpenseTouched && suggestedExpense !== null) {
      setFuelExpenseAmount(suggestedExpense.toFixed(2));
    }
  }, [suggestedExpense, fuelExpenseTouched]);
  const fuelExpenseInvalid =
    showFuelExpense && addFuelExpense && !(Number(fuelExpenseAmount.replace(",", ".")) > 0);

  // Prezzo per l'anteprima: snapshot del volo se già salvato sullo stesso aereo, altrimenti prezzo attuale dell'aereo.
  const fuelPriceForPreview = (() => {
    if (!isPartnershipAircraft) return 0;
    if (
      existingFuelPrice && existingFuelPrice > 0 &&
      aircraftRegistration === initial.aircraftRegistration
    ) {
      return existingFuelPrice;
    }
    return isPartnershipAircraft.fuelPricePerLiter;
  })();

  const totalCost = useMemo(() => {
    const hourlyBase =
      (durationMinutes / 60) *
      (Number.isFinite(effectiveRentalRate) ? effectiveRentalRate : 0);
    const base =
      workshopActive
        ? 0
        : isPartnershipAircraft && fuelBurn !== null
        ? companyFlightCost({
            durationMinutes,
            hourlyFuelCost: isPartnershipAircraft.hourlyFuelCost,
            hourlyMaintCost: isPartnershipAircraft.hourlyMaintCost,
            hourlyEngineFund: isPartnershipAircraft.hourlyEngineFund,
            fuel: fuelLiters,
            fuelPrice: fuelPriceForPreview,
            excludeFuel: isPartnershipAircraft.disableSharedFund,
          })
        : hourlyBase;

    const instructor = instructorMinutesNumber > 0 ?
      (instructorMinutesNumber / 60) *
      (Number.isFinite(instructorRateNumber) ? instructorRateNumber : 0) : 0;

    return base + instructor;
  }, [
    durationMinutes,
    instructorMinutesNumber,
    instructorRateNumber,
    effectiveRentalRate,
    isPartnershipAircraft,
    fuelBurn,
    fuelLiters,
    fuelPriceForPreview,
    workshopActive,
  ]);

  const deductedAmount = useMemo(() => {
    if (isPartnershipAircraft) {
      return instructorMinutesNumber > 0 ?
        (instructorMinutesNumber / 60) *
        (Number.isFinite(instructorRateNumber) ? instructorRateNumber : 0) : 0;
    }
    return totalCost;
  }, [totalCost, isPartnershipAircraft, instructorMinutesNumber, instructorRateNumber]);

  const effectiveSubmitLabel = useMemo(() => {
    if (ideaActive) {
      return "Salva in Prossimamente";
    }

    if(mode === "edit" && initial.isDraft && isTodayOrPastDateTime) {
      return "Conferma volo";
    }

    return mode === "edit"
      ? "Salva modifiche"
      : insertMode === "PAST"
        ? "Salva volo"
        : "Salva pianificazione"
  }, [initial.isDraft, insertMode, isTodayOrPastDateTime, mode, ideaActive]);

  return (
    <div className="grid grid-2">
      <form action={action} className="grid" onKeyDown={formEnterGuard} onSubmit={handleSubmit}>
        {ideaOption?.ideaId ? (
          <input type="hidden" name="flightIdeaId" value={ideaOption.ideaId} />
        ) : null}
        {mode === "edit" && movementId ? (
          <input type="hidden" name="movementId" value={movementId} />
        ) : null}
        {bookingId ? (
          <input type="hidden" name="bookingId" value={bookingId} />
        ) : null}
        {backTo ? (
          <input type="hidden" name="backTo" value={backTo} />
        ) : null}

        <div className="card">
          <div className="field">
            <div className="field">
              <label htmlFor="insertMode">Tipologia inserimento</label>
              <select
                className="select"
                id="insertMode"
                name="insertMode"
                value={insertMode}
                onChange={(e) => {
                  const nextMode = e.target.value as "PAST" | "FUTURE";
                  setInsertMode(nextMode);
                  setInputMode(nextMode === "FUTURE" ? "MANUAL" : "HOBBS");
                }}
              >
                <option value="PAST">Volo passato</option>
                <option value="FUTURE">Pianificazione</option>
              </select>
            </div>

            {!ideaActive && (
              <>
                <label htmlFor="date">*Data e ora</label>
                <input
                  className="input"
                  id="date"
                  name="date"
                  type="datetime-local"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  max={insertMode === "PAST" ? formatDateTimeInput(new Date()) : undefined}
                  min={insertMode === "FUTURE" ? formatDateTimeInput(new Date()) : undefined}
                  required
                />
              </>
            )}
            {ideaAvailable && (
              <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 44, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={ideaChecked}
                  onChange={(e) => {
                    setIdeaChecked(e.target.checked);
                    setIdeaError(null);
                  }}
                />
                Prossimamente (senza data)
              </label>
            )}
          </div>

          {ideaActive && (
            <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 12 }}>
              {mode === "edit" && (
                <div role="note" style={{ fontSize: "0.85rem", color: "var(--danger)" }}>
                  Controlla tipologia di tratta e durata prima di salvare: la pianificazione conserva solo la durata totale.
                </div>
              )}
              <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexWrap: "wrap", gap: 12 }}>
                <legend style={{ fontWeight: 600, fontSize: "0.95rem", marginBottom: 8 }}>Giorni possibili</legend>
                {["Lun", "Mar", "Mer", "Gio", "Ven", "Sab", "Dom"].map((label, i) => (
                  <label key={label} style={{ display: "inline-flex", alignItems: "center", gap: 4, minHeight: 32 }}>
                    <input
                      type="checkbox"
                      name="ideaWeekdays"
                      value={i + 1}
                      checked={ideaWeekdays.includes(i + 1)}
                      onChange={(e) =>
                        setIdeaWeekdays(
                          e.target.checked ? [...ideaWeekdays, i + 1] : ideaWeekdays.filter((d) => d !== i + 1)
                        )
                      }
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              <div className="grid grid-2">
                <div className="field">
                  <label htmlFor="ideaDayPart">Fascia di partenza</label>
                  <select className="select" id="ideaDayPart" name="ideaDayPart" value={ideaDayPart} onChange={(e) => setIdeaDayPart(e.target.value)}>
                    <option value="ANY">Qualsiasi</option>
                    <option value="MORNING">Mattina</option>
                    <option value="AFTERNOON">Pomeriggio</option>
                  </select>
                </div>
                {hasStopField ? (
                  <div className="field">
                    <label htmlFor="ideaStopMinutes">Sosta (minuti)</label>
                    <input className="input" id="ideaStopMinutes" name="ideaStopMinutes" type="number" inputMode="numeric" min={0} max={600} value={ideaStopMinutes} onChange={(e) => setIdeaStopMinutes(e.target.value)} />
                  </div>
                ) : (
                  <input type="hidden" name="ideaStopMinutes" value={ideaStopMinutes} />
                )}
                <div className="field">
                  <label htmlFor="ideaValidUntil">Valido fino al (facoltativo)</label>
                  <input className="input" id="ideaValidUntil" name="ideaValidUntil" type="date" value={ideaValidUntil} onChange={(e) => setIdeaValidUntil(e.target.value)} />
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-2">
            <div className="field" style={{ marginTop: "16px" }}>
              <label htmlFor="aircraftRegistration">*Marche</label>
              <input
                className="input"
                id="aircraftRegistration"
                name="aircraftRegistration"
                list="partnershipAircraftsList"
                value={aircraftRegistration}
                onChange={(e) => {
                  const reg = e.target.value.toUpperCase();
                  setAircraftRegistration(reg);
                  const pa = partnershipAircrafts.find(a => a.registration === reg);
                  if (pa) {
                    setAircraftType(pa.type);
                  } else {
                    const ra = rentalAircrafts.find(a => a.registration === reg);
                    if (ra) {
                      setAircraftType(ra.type);
                      setRentalRate(String(ra.hourlyCost));
                    }
                  }
                }}
                required
              />
              <datalist id="partnershipAircraftsList">
                {partnershipAircrafts.map(pa => (
                  <option key={pa.id} value={pa.registration}>{pa.type} (Società)</option>
                ))}
                {rentalAircrafts.map(ra => (
                  <option key={ra.id} value={ra.registration}>{ra.type} (Noleggio Configurato)</option>
                ))}
              </datalist>
            </div>

            <div className="field">
              <label htmlFor="aircraftType">*Tipo</label>
              <input
                className="input"
                id="aircraftType"
                name="aircraftType"
                value={aircraftType}
                onChange={(e) => setAircraftType(e.target.value)}
                required
              />
            </div>
          </div>

          {pilotChoices && pilotChoices.length > 0 && (
            <div className="field" style={{ marginTop: "16px" }}>
              <label htmlFor="pilotUserId">Volo di</label>
              <select
                className="select"
                id="pilotUserId"
                name="pilotUserId"
                value={pilotUserId}
                onChange={(e) => setPilotUserId(e.target.value)}
              >
                {pilotChoices.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.name}{m.id === currentUserId ? " (tu)" : ""}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
            <div className="grid grid-2">
              <div className="field">
                <label htmlFor="takeoffPlace">Luogo decollo</label>
                <input
                  className="input"
                  id="takeoffPlace"
                  name="takeoffPlace"
                  list="visitedPlacesList"
                  value={takeoffPlace}
                  onChange={(e) => setTakeoffPlace(e.target.value)}
                  placeholder="Es. Dovera"
                />
                {isPartnershipAircraft && !ideaActive && (
                  <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
                    <input
                      type="checkbox"
                      name="isWorkshop"
                      checked={isWorkshop}
                      onChange={(e) => setIsWorkshop(e.target.checked)}
                    />
                    Volo officina
                  </label>
                )}
                {workshopActive && (
                  <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    Volo locale: costo ripartito tra tutti i soci, escluso dal riparto delle spese per ore.
                  </span>
                )}
                {workshopActive && mode === "edit" && isTodayOrPastDateTime && !initial.isWorkshop && (
                  <span style={{ fontSize: 12, marginTop: 4, color: "var(--danger)" }}>
                    Attenzione: è un volo già effettuato. Segnarlo come officina cambia il costo e il rendiconto del mese in cui è stato fatto.
                  </span>
                )}
              </div>

              <div className="field">
                <label htmlFor="arrivalPlace">Luogo arrivo</label>
                <div className="input-action">
                  {workshopActive && <input type="hidden" name="arrivalPlace" value={takeoffPlace} />}
                  <input
                    className="input"
                    id="arrivalPlace"
                    name={workshopActive ? undefined : "arrivalPlace"}
                    list="visitedPlacesList"
                    value={workshopActive ? takeoffPlace : arrivalPlace}
                    onChange={(e) => setArrivalPlace(e.target.value)}
                    placeholder="Es. Dovera"
                    disabled={workshopActive}
                  />
                  <button
                    className="btn secondary icon-btn"
                    type="button"
                    disabled={workshopActive}
                    onClick={() => setArrivalPlace(takeoffPlace)}
                    aria-label="Copia il luogo di decollo nell'arrivo"
                    title="Volo locale"
                  >
                    <CopyArrowIcon size={18} />
                  </button>
                </div>
              </div>
            </div>

            {/* Tappe Intermedie */}
            {!workshopActive && (
            <div style={{ display: "flex", flexDirection: "column", gap: "12px", border: "1px solid var(--border)", borderRadius: "12px", padding: "16px", background: "var(--bg, rgba(0,0,0,0.02))" }}>
              <label style={{ fontWeight: 700, fontSize: "0.9rem", color: "var(--text)" }}>📍 Tappe Intermedie</label>
              {tappe.length === 0 ? (
                <span className="muted" style={{ fontSize: "0.85rem" }}>Nessuna tappa intermedia inserita.</span>
              ) : null}
              {tappe.map((tappa, idx) => (
                <div key={idx} data-tappa="" style={{ display: "flex", flexDirection: "column", gap: "8px", paddingTop: idx > 0 ? "12px" : 0, borderTop: idx > 0 ? "1px solid var(--border)" : "none", minWidth: 0 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.85rem", color: "var(--muted)", minWidth: 0 }}>
                  Tappa {idx + 1}
                  <input
                    className="input"
                    type="text"
                    list="visitedPlacesList"
                    value={tappa}
                    onChange={(e) => {
                      const newTappe = [...tappe];
                      newTappe[idx] = e.target.value;
                      setTappe(newTappe);
                    }}
                    placeholder="Es. Linate"
                    style={{ width: "100%", minHeight: "44px", boxSizing: "border-box" }}
                  />
                  </label>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem", whiteSpace: "nowrap", minHeight: "44px" }}>
                    <input
                      type="checkbox"
                        checked={!overflights.includes(idx)}
                      onChange={(e) =>
                        setOverflights(
                          e.target.checked
                            ? overflights.filter((i) => i !== idx)
                            : [...overflights, idx]
                        )
                      }
                    />
                    🛬 Atterraggio
                  </label>
                  <button
                    className="btn secondary"
                    type="button"
                    onClick={() => {
                      const newTappe = tappe.filter((_, i) => i !== idx);
                      setTappe(newTappe);
                      setTappeTimes(tappeTimes.filter((_, i) => i !== idx));
                      setOverflights(
                        overflights.filter((i) => i !== idx).map((i) => (i > idx ? i - 1 : i))
                      );
                    }}
                    style={{ padding: "8px 12px", height: "auto", minHeight: "44px", fontSize: "0.85rem", color: "var(--danger)", borderColor: "var(--danger)" }}
                  >
                    Rimuovi
                  </button>
                  </div>
                  {insertMode === "FUTURE" && !ideaActive && !overflights.includes(idx) && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.85rem", color: "var(--muted)", minWidth: 0 }}>
                      Ripartenza prevista
                      <input
                        className="input"
                        type="datetime-local"
                            min={
                          [date, ...tappeTimes.slice(0, idx)]
                            .filter((v, i) => v && (i === 0 || !overflights.includes(i - 1)))
                            .pop() || undefined
                        }
                        value={tappeTimes[idx] ?? ""}
                        onChange={(e) => {
                          const next = [...tappeTimes];
                          next[idx] = e.target.value;
                          setTappeTimes(next);
                        }}
                        style={{ width: "100%", minHeight: "44px", boxSizing: "border-box" }}
                      />
                    </label>
                  )}
                </div>
              ))}
              <button
                className="btn secondary"
                type="button"
                onClick={() => {
                  setTappe([...tappe, ""]);
                  setTappeTimes([...tappeTimes, ""]);
                }}
                style={{ alignSelf: "flex-start", padding: "6px 12px", height: "auto", fontSize: "0.85rem", marginTop: "4px" }}
              >
                ➕ Aggiungi Tappa
              </button>
            </div>
            )}

            <input type="hidden" name="intermediatePlaces" value={workshopActive ? "" : tappe.filter(t => t.trim() !== "").join(",")} />
            <input
              type="hidden"
              name="intermediateTimes"
              value={
                workshopActive || insertMode !== "FUTURE"
                  ? ""
                  : JSON.stringify(
                      tappe
                        .map((t, i) => ({ t, time: overflights.includes(i) ? "" : tappeTimes[i] ?? "" }))
                        .filter((x) => x.t.trim() !== "")
                        .map((x) => x.time)
                    )
              }
            />
            <input type="hidden" name="overflightPlaces" value={workshopActive ? "" : overflightPlacesValue} />
          </div>

          <datalist id="visitedPlacesList">
            {visitedPlaces.map((place) => (
              <option key={place} value={place} />
            ))}
          </datalist>

          {!ideaActive && (
          <div className="field" style={{ marginTop: "16px" }}>
            <label htmlFor="gpxFiles">Tracce GPX</label>
            <input
              ref={gpxInputRef}
              className="input"
              id="gpxFiles"
              name="gpxFiles"
              type="file"
              accept=".gpx,application/gpx+xml"
              multiple
              disabled={workshopActive}
              onChange={handleGpxFilesChange}
            />
            <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              {workshopActive
                ? "Le tracce GPX non sono disponibili per i voli officina."
                : "Carica uno o più file GPX per precompilare data/ora di partenza e durata totale del volo."}
            </span>
            {gpxFileNames.length > 0 && (
              <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                File selezionati: {gpxFileNames.join(", ")}
              </span>
            )}
            {gpxError && (
              <span style={{ fontSize: 12, marginTop: 4, color: "var(--danger)" }}>{gpxError}</span>
            )}
            {existingGpx.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  Già caricati (l'eliminazione è immediata e definitiva, anche se poi non salvi il volo):
                </span>
                <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                  {existingGpx.map((f) => (
                    <li key={f.id} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 13, wordBreak: "break-all", minWidth: 0, flex: "1 1 100%" }}>
                        {f.name}
                        {typeof f.size === "number" ? ` (${Math.max(1, Math.round(f.size / 1024))} KB)` : ""}
                      </span>
                      <button
                        type="button"
                        className="btn secondary"
                        style={{ flex: 1, minHeight: 44 }}
                        disabled={viewLoadingId !== null}
                        onClick={() => viewExistingGpx(f.id)}
                      >
                        {viewLoadingId === f.id ? "Apertura..." : "Visualizza"}
                      </button>
                      {canDeleteGpx && (
                        <button
                          type="button"
                          className="btn secondary"
                          style={{ flex: 1, minHeight: 44 }}
                          disabled={gpxDeleting}
                          onClick={() => removeExistingGpx(f.id)}
                        >
                          {gpxDeleteArmed === f.id ? "Tocca ancora per eliminare" : "Elimina"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {gpxPreviewFiles && (
              <GpxUploadPreview
                files={gpxPreviewFiles}
                dep={takeoffPlace.trim() || undefined}
                arr={arrivalPlace.trim() || undefined}
                stops={tappe.map((t) => t.trim()).filter(Boolean)}
                flightDate={date || null}
                onConfirm={confirmGpxPreview}
                onCancel={cancelGpxPreview}
                existing={existingGpx.filter((f): f is { id: string; name: string; size: number } => typeof f.size === "number")}
              />
            )}
            {viewGpx && (
              <GpxUploadPreview
                readOnly
                files={viewGpx}
                dep={takeoffPlace.trim() || undefined}
                arr={arrivalPlace.trim() || undefined}
                stops={tappe.map((t) => t.trim()).filter(Boolean)}
                flightDate={date || null}
                onConfirm={() => {}}
                onCancel={() => setViewGpx(null)}
              />
            )}
          </div>
          )}
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Tempi</h3>

          {insertMode === "PAST" && (
            <div className="field" style={{ marginBottom: "16px" }}>
              <label htmlFor="inputMode">Modalità durata</label>
              <select
                className="select"
                id="inputMode"
                name="inputMode"
                value={inputMode}
                onChange={(e) => setInputMode(e.target.value as "HOBBS" | "MANUAL")}
              >
                <option value="HOBBS">Da orametro</option>
                <option value="MANUAL">Manuale</option>
              </select>
            </div>
          )}

          {insertMode === "PAST" && inputMode === "HOBBS" ? (
            <>
              <div className="grid grid-2">
                <div className="field">
                  <label>*Orametro partenza — ore</label>
                  <input
                    className="input"
                    name="hobbsStartHours"
                    type="number"
                    min="0"
                    autoComplete="off"
                    value={hobbsStartHours}
                    placeholder="Ore partenza"
                    onChange={(e) => setHobbsStartHours(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label>*Orametro partenza — minuti</label>
                  <input
                    className="input"
                    name="hobbsStartMinutes"
                    type="number"
                    min="0"
                    max="59"
                    autoComplete="off"
                    value={hobbsStartMinutes}
                    placeholder="Minuti partenza"
                    onChange={(e) => setHobbsStartMinutes(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label>*Orametro arrivo — ore</label>
                  <input
                    className="input"
                    name="hobbsEndHours"
                    type="number"
                    min="0"
                    autoComplete="off"
                    value={hobbsEndHours}
                    placeholder="Ore arrivo"
                    onChange={(e) => setHobbsEndHours(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label>*Orametro arrivo — minuti</label>
                  <input
                    className="input"
                    name="hobbsEndMinutes"
                    type="number"
                    min="0"
                    max="59"
                    autoComplete="off"
                    value={hobbsEndMinutes}
                    placeholder="Minuti arrivo"
                    onChange={(e) => setHobbsEndMinutes(e.target.value)}
                    required
                  />
                </div>
              </div>
            </>
          ) : (
            <div className="grid grid-2">
              {insertMode === "FUTURE" && (
                <>
                  <div className="field">
                    <label htmlFor="routeMode">Tipologia tratta</label>
                    <select
                      className="select"
                      id="routeMode"
                      name="routeMode"
                      value={routeMode}
                      onChange={(e) =>
                        setRouteMode(e.target.value as "SINGLE" | "DOUBLE")
                      }
                    >
                      <option value="SINGLE">Tratta singola</option>
                      <option value="DOUBLE">Tratta doppia (A / R)</option>
                    </select>
                  </div>

                  <div className="field">
                    <label>*Riscaldamento motore</label>
                    <input
                      className="input"
                      name="warmupMinutes"
                      type="number"
                      min="0"
                      autoComplete="off"
                      value={warmupMinutes}
                      onChange={(e) => setWarmupMinutes(e.target.value)}
                      required
                    />
                  </div>
                </>
              )}

              <div className="field">
                <label>*Ore volo</label>
                <input
                  className="input"
                  name="manualHours"
                  type="number"
                  min="0"
                  autoComplete="off"
                  value={manualHours}
                  onChange={(e) => {
                    manualDurationTouchedRef.current = true;
                    setManualHours(e.target.value);
                  }}
                />
              </div>

              <div className="field">
                <label>*Minuti volo</label>
                <input
                  className="input"
                  name="manualMinutes"
                  type="number"
                  min="0"
                  max="59"
                  autoComplete="off"
                  value={manualMinutes}
                  onChange={(e) => {
                    manualDurationTouchedRef.current = true;
                    setManualMinutes(e.target.value);
                  }}
                />
              </div>
            </div>
          )}

          {insertMode === "PAST" ? (
            <div className="grid grid-2" style={{ marginTop: "16px" }}>
              <div className="field">
                <label htmlFor="engineOn">Accensione motore</label>
                <input
                  className="input"
                  id="engineOn"
                  name="engineOn"
                  type="datetime-local"
                  value={engineOn}
                  onChange={(e) => setEngineOn(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="takeoffAt">Decollo</label>
                <input
                  className="input"
                  id="takeoffAt"
                  name="takeoffAt"
                  type="datetime-local"
                  value={takeoffAt}
                  onChange={(e) => setTakeoffAt(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="landingAt">Atterraggio</label>
                <input
                  className="input"
                  id="landingAt"
                  name="landingAt"
                  type="datetime-local"
                  value={landingAt}
                  onChange={(e) => setLandingAt(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="engineOff">Spegnimento motore</label>
                <input
                  className="input"
                  id="engineOff"
                  name="engineOff"
                  type="datetime-local"
                  value={engineOff}
                  onChange={(e) => setEngineOff(e.target.value)}
                />
              </div>
            </div>
          ) : (
            // Bozza: gli orari registrati dall'ACARS non devono andare persi al salvataggio.
            <>
              <input type="hidden" name="engineOn" value={engineOn} />
              <input type="hidden" name="takeoffAt" value={takeoffAt} />
              <input type="hidden" name="landingAt" value={landingAt} />
              <input type="hidden" name="engineOff" value={engineOff} />
            </>
          )}
        </div>

        {insertMode === "PAST" && (
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Carburante</h3>

            <div className="grid grid-2">
              <div className="field">
                <label htmlFor="fuelStartLiters">Carburante a bordo alla partenza (L)</label>
                <input
                  className="input"
                  id="fuelStartLiters"
                  name="fuelStartLiters"
                  type="number"
                  step="1"
                  min="0"
                  max={fuelMax}
                  inputMode="numeric"
                  value={fuelStart}
                  onChange={(e) => {
                    capFix.edited("fuelStart");
                    setFuelStart(e.target.value);
                  }}
                  onBlur={() => capFix.onBlurCap("fuelStart", "Carburante alla partenza", fuelStart, fuelMax, setFuelStart)}
                />
              </div>

              <div className="field">
                <label htmlFor="fuelEnRouteLiters">Rifornimento in rotta (L)</label>
                <input
                  className="input"
                  id="fuelEnRouteLiters"
                  name="fuelEnRouteLiters"
                  type="number"
                  step="1"
                  min="0"
                  max={fuelMax}
                  inputMode="numeric"
                  value={workshopActive ? "" : fuelEnRoute}
                  disabled={workshopActive}
                  onChange={(e) => {
                    const next = e.target.value;
                    // Transizione da vuoto/0 a > 0: la spunta ricompare già selezionata
                    if (!((parseLitersField(fuelEnRoute) ?? 0) > 0) && (parseLitersField(next) ?? 0) > 0) {
                      setAddFuelExpense(true);
                    }
                    setFuelEnRoute(next);
                  }}
                />
                <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  {workshopActive
                    ? "Disattivato: il volo officina è un volo locale."
                    : "Litri aggiunti durante una o più tappe del volo, senza usare la benzina dell'hangar."}
                </span>
              </div>

              {showFuelExpense && (
                <div className="field">
                  <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      name="addFuelExpense"
                      checked={addFuelExpense}
                      onChange={(e) => setAddFuelExpense(e.target.checked)}
                    />
                    Aggiungi il rifornimento alle transazioni della società
                  </label>
                  {addFuelExpense && (
                    <>
                      <label htmlFor="fuelExpenseAmount" style={{ marginTop: 8 }}>*Prezzo pagato (€)</label>
                      <input
                        className="input"
                        id="fuelExpenseAmount"
                        name="fuelExpenseAmount"
                        type="number"
                        step="0.01"
                        min="0.01"
                        inputMode="decimal"
                        required
                        value={fuelExpenseAmount}
                        onChange={(e) => {
                          setFuelExpenseTouched(true);
                          setFuelExpenseAmount(e.target.value);
                        }}
                      />
                      <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                        Registrato come anticipo spesa per ore di volo, a tuo credito. Controlla di non aver già inserito questo rifornimento a mano tra le transazioni.
                      </span>
                    </>
                  )}
                </div>
              )}

              <div className="field">
                <label htmlFor="fuelEndLiters">Carburante a bordo all&apos;arrivo (L)</label>
                <input
                  className="input"
                  id="fuelEndLiters"
                  name="fuelEndLiters"
                  type="number"
                  step="1"
                  min="0"
                  max={fuelMax}
                  inputMode="numeric"
                  value={fuelEnd}
                  onChange={(e) => {
                    capFix.edited("fuelEnd");
                    setFuelEnd(e.target.value);
                  }}
                  onBlur={() => capFix.onBlurCap("fuelEnd", "Carburante all'arrivo", fuelEnd, fuelMax, setFuelEnd)}
                />
                <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Litri nei serbatoi dell&apos;aereo a fine volo. Aggiorna la barra «A bordo» senza registrare un rifornimento.
                </span>
              </div>

              <div className="field">
                <label htmlFor="fuelHangarLiters">Carburante rimasto in hangar (L)</label>
                <input
                  className="input"
                  id="fuelHangarLiters"
                  name="fuelHangarLiters"
                  type="number"
                  step="1"
                  min="0"
                  max={tanksLimit(isPartnershipAircraft?.hangarCapacityLiters ?? 0)}
                  inputMode="numeric"
                  value={fuelHangar}
                  onChange={(e) => {
                    capFix.edited("fuelHangar");
                    setFuelHangar(e.target.value);
                  }}
                  onBlur={() =>
                    capFix.onBlurCap("fuelHangar", "Carburante in hangar", fuelHangar, tanksLimit(isPartnershipAircraft?.hangarCapacityLiters ?? 0), setFuelHangar)
                  }
                />
                <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Litri nelle taniche dell&apos;hangar a fine volo, da leggere dopo l&apos;eventuale rifornimento dalle taniche. Aggiorna la barra «In hangar» senza registrare un rifornimento.
                </span>
              </div>
            </div>

            {fuelBurn !== null && (
              <p style={{ margin: "12px 0 0", fontWeight: 600 }}>Consumo registrato: {formatLiters(fuelBurn)}</p>
            )}
            {fuelInconsistent && (
              <div className="error" style={{ marginTop: 12 }}>
                <span>I litri non tornano (all&apos;arrivo risulta più carburante di quello a bordo): il costo del carburante verrà calcolato sulle ore di volo.</span>
              </div>
            )}
            {!fuelInconsistent && fuelArrivalTooHigh && arrivalDismissed !== arrivalKey && (
              <div style={{ marginTop: 12 }}>
                <MismatchPanel
                  message="Il carburante all'arrivo è maggiore di partenza più rifornimento in rotta."
                  options={[
                    ...(arrivalFixStart !== null
                      ? [{ label: `Partenza = ${arrivalFixStart} L`, apply: () => setFuelStart(String(arrivalFixStart)) }]
                      : []),
                    ...(arrivalFixEnd !== null
                      ? [{ label: `Arrivo = ${arrivalFixEnd} L`, apply: () => setFuelEnd(String(arrivalFixEnd)) }]
                      : []),
                  ]}
                  onDismiss={() => setArrivalDismissed(arrivalKey)}
                />
              </div>
            )}
            <div style={{ marginTop: 12 }}>
              <CapNotices
                notices={capFix.notices}
                undo={capFix.undo}
                setters={{ fuelStart: setFuelStart, fuelEnd: setFuelEnd, fuelHangar: setFuelHangar }}
              />
            </div>
          </div>
        )}

        <div className="card">
          <div className="grid grid-2">
            {dateBipoExam && <div className="field">
              <label htmlFor="passengerName">Passeggero</label>
              <input
                className="input"
                id="passengerName"
                name="passengerName"
                value={passengerName}
                onChange={(e) => {
                  setPassengerName(e.target.value)

                  if (e.target.value) {
                    setInstructorName("")
                    setInstructorMinutes("")
                  }
                }}
                placeholder="Nome passeggero (se presente)"
              />
            </div>}

            <div className="field">
              <label htmlFor="instructorName">Istruttore</label>
              <input
                className="input"
                id="instructorName"
                name="instructorName"
                value={instructorName}
                onChange={(e) => {
                  setInstructorName(e.target.value)

                  if (e.target.value) {
                    setPassengerName("")

                    if (!instructorMinutes) {
                      setInstructorMinutes(String(durationMinutes))
                    }
                  }
                }}
                placeholder="Nome istruttore (se presente)"
              />
            </div>

            <div className="field">
              <label>Minuti istruttore</label>
              <input
                className="input"
                name="instructorMinutes"
                type="number"
                min="0"
                max={durationMinutes}
                value={instructorMinutes}
                placeholder={durationMinutes > 0 ? `Tra 0 e ${durationMinutes} minuti` : "Inserisci prima un tempo di volo valido"}
                onChange={(e) => setInstructorMinutes(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Costi</h3>

          <div className="grid grid-2">
            <div className="field">
              <label htmlFor="rentalRateApplied">
                *{isPartnershipAircraft ? "Tariffa societaria (Costo orario totale)" : "Tariffa noleggio applicata (€/h)"}
              </label>
              <input
                className="input"
                id="rentalRateApplied"
                name="rentalRateApplied"
                type="number"
                min="0"
                step="0.01"
                value={isPartnershipAircraft ? effectiveRentalRate : rentalRate}
                onChange={(e) => {
                  if (!isPartnershipAircraft) {
                    setRentalRate(e.target.value);
                  }
                }}
                readOnly={!!isPartnershipAircraft}
                required
              />
              {isPartnershipAircraft && <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>Tariffa calcolata dai costi orari della società.</span>}
              {!isPartnershipAircraft && configuredRentalAircraft && <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>Quota oraria precompilata in base all'aereo configurato.</span>}
            </div>

            <div className="field">
              <label htmlFor="instructorRateApplied">
                *Tariffa istruttore applicata (€/h)
              </label>
              <input
                className="input"
                id="instructorRateApplied"
                name="instructorRateApplied"
                type="number"
                min="0"
                step="0.01"
                value={instructorRate}
                onChange={(e) => setInstructorRate(e.target.value)}
                required
              />
            </div>
          </div>
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Dettagli</h3>

          <div className="field">
            <label htmlFor="notes">Note</label>
            <textarea
              className="textarea"
              id="notes"
              name="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          {insertMode === "FUTURE" && !ideaActive && (isPartnershipAircraft || hasLinkedBooking) && (
            <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 12, border: "1px solid var(--border)", borderRadius: 12, padding: 16 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 20, flexWrap: "wrap" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={bookingSectionChecked}
                    disabled={hasLinkedBooking}
                    onChange={(e) => setAddBookingChecked(e.target.checked)}
                    {...(!hasLinkedBooking ? { name: "addBooking" } : {})}
                  />
                  {hasLinkedBooking ? "Aggiorna prenotazione" : "Aggiungi prenotazione"}
                </label>

                {bookingSectionChecked && (
                  <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <input
                      type="checkbox"
                      name="bookingAllDay"
                      checked={bookingAllDay}
                      onChange={(e) => setBookingAllDay(e.target.checked)}
                    />
                    Tutto il giorno
                  </label>
                )}
              </div>

              {hasLinkedBooking ? (
                <input type="hidden" name="addBooking" value="on" />
              ) : null}

              {bookingSectionChecked && (
                <div className="grid grid-2">
                  <div className="field">
                    <label htmlFor="bookingStartTime">*Inizio prenotazione</label>
                    <input
                      className="input"
                      id="bookingStartTime"
                      name="bookingStartTime"
                      type="datetime-local"
                      value={bookingStartTime}
                      readOnly={bookingAllDay}
                      onChange={(e) => {
                        setBookingStartTouched(true);
                        setBookingStartTime(e.target.value);
                      }}
                      required
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="bookingEndTime">*Fine prenotazione</label>
                    <input
                      className="input"
                      id="bookingEndTime"
                      name="bookingEndTime"
                      type="datetime-local"
                      value={bookingEndTime}
                      readOnly={bookingAllDay}
                      onChange={(e) => {
                        setBookingEndTouched(true);
                        setBookingEndTime(e.target.value);
                      }}
                      required
                    />
                  </div>
                </div>
              )}

              {bookingSectionChecked && bookingOverlap && (
                <div className="error">
                  <span>
                    ⚠️ L&apos;aereo è già prenotato da <strong>{bookingOverlap.userName}</strong> in questa fascia oraria:
                    <br />
                    Dal {new Date(bookingOverlap.startTime).toLocaleString("it-IT")} al {new Date(bookingOverlap.endTime).toLocaleString("it-IT")}
                    {bookingOverlap.notes ? <>
                      <br />
                      Note: <i>{bookingOverlap.notes}</i>
                    </> : null}
                  </span>
                </div>
              )}
            </div>
          )}

          {(durationMinutes === 0 || durationMinutes === Number(warmupMinutes || 0) || (instructorMinutesNumber > 0 && instructorMinutesNumber > durationMinutes)) && <div className="error" style={{ marginTop: 16 }}>
            <span>Imposta una durata valida.</span>
          </div>}

          {ideaActive && ideaError && (
            <div className="error" role="alert" style={{ marginTop: 16 }}>
              <span>⚠️ {ideaError}</span>
            </div>
          )}

          <div className="row" style={{ gap: 12, marginTop: "16px" }}>
            <SubmitButton disabled={
              ideaPending ||
              durationMinutes === 0 ||
              durationMinutes === Number(warmupMinutes || 0) ||
              (instructorMinutesNumber > 0 && instructorMinutesNumber > durationMinutes) ||
              (bookingSectionChecked && !!bookingOverlap) ||
              fuelExpenseInvalid
            }>
              {ideaPending ? "Salvataggio..." : effectiveSubmitLabel}
            </SubmitButton>

            <Link href="/logbook" className="btn secondary">
              Annulla
            </Link>
          </div>
        </div>
      </form>

      <div className="card" style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: "1px solid var(--border)", paddingBottom: "12px", marginBottom: "4px" }}>
          <h3 style={{ margin: 0, fontSize: "1.2rem", fontWeight: 700, display: "flex", alignItems: "center", gap: "8px" }}>
            <span>📊</span> Anteprima Volo
          </h3>
          <span className="pill" style={{ fontSize: "0.75rem", padding: "2px 8px" }}>
            {insertMode === "PAST" ? "Consuntivo" : "Stima Pianificata"}
          </span>
        </div>

        {/* METRICS GRID */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: "10px" }}>
          <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: "12px", padding: "10px" }}>
            <div style={{ fontSize: "0.75rem", color: "var(--muted)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: "4px" }}>
              {isPartnershipAircraft ? "Tariffa Societaria" : "Tariffa Noleggio"}
            </div>
            <div style={{ fontSize: "0.95rem", fontWeight: 700, color: "var(--text)" }}>
              € {Number.isFinite(effectiveRentalRate) ? effectiveRentalRate.toFixed(2) : "0.00"}/h
            </div>
          </div>

          <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: "12px", padding: "10px" }}>
            <div style={{ fontSize: "0.75rem", color: "var(--muted)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: "4px" }}>
              Durata Volo
            </div>
            <div style={{ fontSize: "0.95rem", fontWeight: 700, color: "var(--text)" }}>
              {Math.floor(durationMinutes / 60)}h {durationMinutes % 60}m
            </div>
          </div>

          {instructorMinutesNumber > 0 && (
            <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: "12px", padding: "10px", gridColumn: "span 2" }}>
              <div style={{ fontSize: "0.75rem", color: "var(--muted)", fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: "4px" }}>
                Istruttore ({instructorMinutesNumber} min a € {instructorRateNumber.toFixed(2)}/h)
              </div>
              <div style={{ fontSize: "0.95rem", fontWeight: 700, color: "var(--text)" }}>
                Tariffa: € {instructorRateNumber.toFixed(2)}/h
              </div>
            </div>
          )}
        </div>

        {/* COST CARD */}
        {(totalCost > 0 || workshopActive) && (
          <div style={{ 
            background: "linear-gradient(135deg, rgba(31, 111, 91, 0.08) 0%, rgba(20, 82, 66, 0.03) 100%)", 
            border: "1px solid rgba(31, 111, 91, 0.25)", 
            borderRadius: "14px", 
            padding: "16px",
            display: "flex",
            flexDirection: "column",
            gap: "8px"
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: "0.85rem", color: "var(--primary-strong)", fontWeight: 600 }}>
                Costo {insertMode === "PAST" ? "del volo" : "stimato"}
              </span>
              <span style={{ fontSize: "1.4rem", fontWeight: 800, color: "var(--primary-strong)" }}>
                € {totalCost.toFixed(2)}
              </span>
            </div>
            {workshopActive && (
              <span className="muted" style={{ fontSize: 12 }}>Costo ripartito tra tutti i soci</span>
            )}

            {/* PASSENGER SPLIT SECTION */}
            {!instructorName && instructorMinutesNumber === 0 && dateBipoExam != null && (
              <div style={{ 
                borderTop: "1px dashed rgba(31, 111, 91, 0.2)", 
                paddingTop: "10px", 
                marginTop: "4px",
                display: "flex",
                flexDirection: "column",
                gap: "6px"
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.8rem", color: "var(--primary-strong)", fontWeight: 600 }}>
                  <span>👥</span> Divisione Costi Passeggero (Biposto)
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "0.8rem" }}>
                  <div style={{ background: "rgba(255, 255, 255, 0.6)", borderRadius: "8px", padding: "6px 8px" }}>
                    <div style={{ color: "var(--muted)", fontSize: "0.7rem" }}>Quota Pilota (50%)</div>
                    <div style={{ fontWeight: 700, color: "var(--text)" }}>€ {(totalCost / 2).toFixed(2)}</div>
                  </div>
                  <div style={{ background: "rgba(255, 255, 255, 0.6)", borderRadius: "8px", padding: "6px 8px" }}>
                    <div style={{ color: "var(--muted)", fontSize: "0.7rem" }}>Quota Passeggero (50%)</div>
                    <div style={{ fontWeight: 700, color: "var(--text)" }}>€ {(totalCost / 2).toFixed(2)}</div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* BALANCE ACCOUNT IMPACT */}
        {deductedAmount > 0 && (
          <div style={{ 
            background: "var(--bg)", 
            border: "1px solid var(--border)", 
            borderRadius: "14px", 
            padding: "16px",
            display: "flex",
            flexDirection: "column",
            gap: "10px"
          }}>
            <div style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--text)", borderBottom: "1px solid var(--border)", paddingBottom: "6px", marginBottom: "2px" }}>
              💳 Saldo Personale AeroClub
            </div>
            
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem" }}>
              <span style={{ color: "var(--muted)" }}>Saldo attuale:</span>
              <span style={{ fontWeight: 600 }}>€ {currentBalance.toFixed(2)}</span>
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.9rem", alignItems: "center" }}>
              <span style={{ color: "var(--text)", fontWeight: 500 }}>Nuovo saldo {insertMode === "PAST" ? "" : "stimato"}:</span>
              <span style={{ fontWeight: 700, color: (currentBalance - deductedAmount < 0) ? "var(--danger)" : "var(--text)" }}>
                € {(currentBalance - deductedAmount).toFixed(2)}
              </span>
            </div>

            {/* Top up warning if negative */}
            {currentBalance - deductedAmount < 0 && (
              <div style={{ 
                background: "rgba(180, 35, 24, 0.05)", 
                border: "1px solid rgba(180, 35, 24, 0.15)",
                borderRadius: "10px", 
                padding: "8px 10px",
                marginTop: "4px"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", alignItems: "center" }}>
                  <span style={{ color: "var(--danger)", fontWeight: 600 }}>Ricarica necessaria {insertMode === "PAST" ? "" : "stimata"}:</span>
                  <span style={{ fontWeight: 800, color: "var(--danger)" }}>
                    € {(deductedAmount - currentBalance).toFixed(2)}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* PARTNERSHIP AIRCRAFT NOTICE */}
        {totalCost > 0 && isPartnershipAircraft && (
          <div style={{ 
            background: "rgba(2, 132, 199, 0.06)", 
            border: "1px solid rgba(2, 132, 199, 0.2)", 
            borderRadius: "14px", 
            padding: "14px",
            fontSize: "0.85rem",
            color: "#0369a1",
            lineHeight: "1.4"
          }}>
            <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: "6px", marginBottom: "6px" }}>
              <span>✈️</span> Volo Società
            </div>
            {instructorMinutesNumber > 0 ? (
              <>
                Il costo dell'aereo (<strong>€ {(totalCost - deductedAmount).toFixed(2)}</strong>) verrà addebitato sulla cassa societaria.
                <br />
                Il costo dell'istruttore (<strong>€ {deductedAmount.toFixed(2)}</strong>) sarà prelevato dal tuo saldo personale AeroClub.
              </>
            ) : (
              "Questo volo non ridurrà il tuo saldo AeroClub. Il costo dell'aereo verrà registrato e rendicontato nel report mensile della società."
            )}
            {/* If passenger split is active, add a minor note */}
            {!instructorName && instructorMinutesNumber === 0 && dateBipoExam != null && (
              <div style={{ marginTop: "6px", borderTop: "1px solid rgba(2, 132, 199, 0.15)", paddingTop: "6px", fontSize: "0.78rem", fontStyle: "italic" }}>
                Nota: La quota societaria a tuo carico rimarrà comunque registrata a tuo nome prima dell'eventuale divisione privata col passeggero.
              </div>
            )}
          </div>
        )}

        {/* FLIGHT HOURS CARD */}
        {durationMinutes > 0 && (
          <div style={{ 
            background: "var(--bg)", 
            border: "1px solid var(--border)", 
            borderRadius: "14px", 
            padding: "16px",
            display: "flex",
            flexDirection: "column",
            gap: "8px"
          }}>
            <div style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--text)", borderBottom: "1px solid var(--border)", paddingBottom: "6px", marginBottom: "2px" }}>
              📈 Progressione Ore Volo
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem" }}>
              <span style={{ color: "var(--muted)" }}>Ore attuali:</span>
              <span style={{ fontWeight: 600 }}>{minutesToHoursMinutes(totalFlightMinutes)}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.9rem", alignItems: "center" }}>
              <span style={{ color: "var(--text)", fontWeight: 500 }}>Nuove ore {insertMode === "PAST" ? "totali" : "stimate"}:</span>
              <span style={{ fontWeight: 700, color: "var(--primary-strong)" }}>
                {minutesToHoursMinutes(totalFlightMinutes + durationMinutes)}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
