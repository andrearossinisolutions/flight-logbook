// Coda offline degli eventi ACARS (localStorage, una per volo). Logica pura: nessuna dipendenza da React o dal db.
import { allLegs, hobbsToMinutes, startNextLeg, takeoffAgain, undoNextLeg, type AcarsData, type TimeKind } from "@/lib/acars-states";
import type { ValuesPatch } from "@/app/acars/actions";

export type AcarsErrorCode = "network" | "auth" | "invalid";

export const MAX_QUEUE_EVENTS = 100;

/** Errore di validazione (evento non applicabile): distinto dai guasti di rete/DB, che si riprovano. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** Valori che il client vedeva prima dell'evento (campo di AcarsData -> valore), per rilevare i conflitti veri. */
export type ExpectedValues = Record<string, string | number | null>;

type Base = {
  id: string;
  /** Istante (ISO, orologio del dispositivo) in cui l'evento è stato creato. */
  createdAt: string;
  /** Impostato da «Riprova» su un evento in conflitto: sovrascrive il valore del server. */
  force?: boolean;
  /** Ultimo errore «invalid» ricevuto dal server: l'evento resta visibile con Riprova / Elimina. */
  error?: string;
  expected?: ExpectedValues;
};

export type QueuedEvent = Base &
  (
    | { op: "time"; kind: TimeKind; at: string }
    | { op: "clearTime"; kind: TimeKind }
    | { op: "values"; patch: ValuesPatch; start: boolean }
    /** Engine Start di una nuova tratta: `legIndex` = numero di tratte chiuse prima dell'evento (idempotente). */
    | { op: "newLeg"; legIndex: number; at: string; fuelStartLiters: number | null }
    /** «Take-off again» da Landed, a motore acceso: stesso `legIndex` idempotente di `newLeg`, senza carburante. */
    | { op: "takeoffAgain"; legIndex: number; at: string }
    /** Back dal Departure di una tratta successiva (o dall'Enroute dopo «Take-off again»): riapre la tratta `legIndex` (= numero di tratte chiuse meno uno). */
    | { op: "undoLeg"; legIndex: number }
  );

/** Evento senza i metadati di coda (id, createdAt, force, error). */
export type EventSpec = QueuedEvent extends infer E ? (E extends unknown ? Omit<E, "id" | "createdAt" | "force" | "error"> : never) : never;

/** Valori attuali (vista) dei campi toccati da un evento: il «valore base» per il controllo di conflitto. */
export function expectedFor(spec: EventSpec, view: AcarsData): ExpectedValues {
  if (spec.op === "newLeg" || spec.op === "takeoffAgain" || spec.op === "undoLeg") return { legs: view.legs.length };
  if (spec.op !== "values") return { [spec.kind]: view[spec.kind] };
  const out: ExpectedValues = {};
  for (const k of LITER_KEYS) if (k in spec.patch) out[k] = view[k];
  if ("hobbsStart" in spec.patch) out.hobbsStartMinutes = view.hobbsStartMinutes;
  if ("hobbsEnd" in spec.patch) out.hobbsEndMinutes = view.hobbsEndMinutes;
  return out;
}

const KINDS: TimeKind[] = ["engineOn", "takeoffAt", "landingAt", "engineOff"];
const queueKey = (movementId: string) => `acars-queue-${movementId}`;

// Nessun tetto qui: oltre MAX_LEGS l'evento arriva al server, che lo rifiuta con un errore visibile invece di sparire.
const isLegIndex = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(new Date(v).getTime());

/** Scarta tutto ciò che non ha la forma attesa (JSON corrotto, versioni vecchie, input ostile lato server). */
export function parseQueuedEvents(raw: unknown): QueuedEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedEvent[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const o = e as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id || o.id.length > 64 || !isIso(o.createdAt)) continue;
    const base: Base = { id: o.id, createdAt: o.createdAt as string };
    if (o.force === true) base.force = true;
    if (typeof o.error === "string") base.error = o.error.slice(0, 300);
    if (o.expected && typeof o.expected === "object" && !Array.isArray(o.expected)) {
      const ex: ExpectedValues = {};
      for (const [k, v] of Object.entries(o.expected as Record<string, unknown>)) {
        if (v === null || typeof v === "number" || typeof v === "string") ex[k.slice(0, 40)] = v;
      }
      base.expected = ex;
    }
    if (o.op === "time" && KINDS.includes(o.kind as TimeKind) && isIso(o.at)) {
      out.push({ ...base, op: "time", kind: o.kind as TimeKind, at: o.at });
    } else if (o.op === "clearTime" && KINDS.includes(o.kind as TimeKind)) {
      out.push({ ...base, op: "clearTime", kind: o.kind as TimeKind });
    } else if (o.op === "newLeg" && isLegIndex(o.legIndex) && isIso(o.at)) {
      out.push({ ...base, op: "newLeg", legIndex: o.legIndex, at: o.at, fuelStartLiters: typeof o.fuelStartLiters === "number" ? o.fuelStartLiters : null });
    } else if (o.op === "takeoffAgain" && isLegIndex(o.legIndex) && isIso(o.at)) {
      out.push({ ...base, op: "takeoffAgain", legIndex: o.legIndex, at: o.at });
    } else if (o.op === "undoLeg" && isLegIndex(o.legIndex)) {
      out.push({ ...base, op: "undoLeg", legIndex: o.legIndex });
    } else if (o.op === "values" && o.patch && typeof o.patch === "object" && !Array.isArray(o.patch)) {
      out.push({ ...base, op: "values", patch: pickPatch(o.patch as Record<string, unknown>), start: o.start === true });
    }
  }
  return out;
}

const LITER_KEYS = ["fuelStartLiters", "fuelEndLiters", "fuelHangarStartLiters", "fuelHangarEndLiters"] as const;

function pickPatch(p: Record<string, unknown>): ValuesPatch {
  const out: ValuesPatch = {};
  for (const k of LITER_KEYS) {
    if (!(k in p)) continue;
    const v = p[k];
    out[k] = typeof v === "number" ? v : null;
  }
  for (const k of ["hobbsStart", "hobbsEnd"] as const) {
    if (!(k in p)) continue;
    const v = p[k] as { hours?: unknown; minutes?: unknown } | null;
    out[k] = v && typeof v.hours === "number" && typeof v.minutes === "number" ? { hours: v.hours, minutes: v.minutes } : null;
  }
  return out;
}

export function readQueue(movementId: string): QueuedEvent[] {
  try {
    const raw = window.localStorage.getItem(queueKey(movementId));
    if (!raw) return [];
    return parseQueuedEvents(JSON.parse(raw)).slice(0, MAX_QUEUE_EVENTS);
  } catch {
    return [];
  }
}

/** Scrive la coda; ritorna false se lo storage non è disponibile (l'evento resterebbe solo in memoria). */
export function writeQueue(movementId: string, events: QueuedEvent[]): boolean {
  try {
    if (events.length === 0) window.localStorage.removeItem(queueKey(movementId));
    else window.localStorage.setItem(queueKey(movementId), JSON.stringify(events));
    return true;
  } catch {
    return false;
  }
}

export function newEventId(): string {
  const c = typeof crypto !== "undefined" ? crypto : undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Vista fusa: dati del server con sopra gli eventi in attesa, in ordine. Gli eventi con errore «invalid» non si
 * applicano (non sono salvati né lo saranno senza una scelta dell'utente) ma restano nella lista della coda.
 */
export function applyQueue(serverData: AcarsData, events: QueuedEvent[]): AcarsData {
  let d: AcarsData = { ...serverData };
  for (const ev of events) {
    if (ev.error) continue;
    if (ev.op === "newLeg") {
      if (d.legs.length === ev.legIndex) d = startNextLeg(d, ev.at, ev.fuelStartLiters);
    } else if (ev.op === "takeoffAgain") {
      if (d.legs.length === ev.legIndex) d = takeoffAgain(d, ev.at);
    } else if (ev.op === "undoLeg") {
      if (d.legs.length > ev.legIndex) d = undoNextLeg(d);
    } else if (ev.op === "time") d[ev.kind] = ev.at;
    else if (ev.op === "clearTime") d[ev.kind] = null;
    else {
      const p = ev.patch;
      for (const k of LITER_KEYS) if (k in p) d[k] = p[k] ?? null;
      if ("hobbsStart" in p) d.hobbsStartMinutes = p.hobbsStart ? hobbsToMinutes(p.hobbsStart.hours, p.hobbsStart.minutes) : null;
      if ("hobbsEnd" in p) d.hobbsEndMinutes = p.hobbsEnd ? hobbsToMinutes(p.hobbsEnd.hours, p.hobbsEnd.minutes) : null;
      if (ev.start && !d.startedAt) d.startedAt = ev.createdAt;
    }
  }
  return d;
}

/**
 * Lotto rinviato dopo una risposta persa: indice dell'ultima ripartenza (`newLeg` / `takeoffAgain`) che il server ha già
 * registrato, -1 se nessuna. Il server elabora in ordine, quindi fino a lì tutto è già stato elaborato e non va rifatto:
 * finirebbe sulla tratta sbagliata. Il numero di tratte non basta come prova (le può aver aperte un altro dispositivo, o
 * possono essere precedenti a un Back in coda): l'orario di apertura della tratta sul server deve venire da questo lotto,
 * cioè dalla ripartenza stessa o da una sua correzione successiva.
 */
export function lastRecordedRestart(serverData: AcarsData, events: QueuedEvent[]): number {
  const legs = allLegs(serverData);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.op !== "newLeg" && ev.op !== "takeoffAgain") continue;
    const kind: TimeKind = ev.op === "newLeg" ? "engineOn" : "takeoffAt";
    const opened = legs[ev.legIndex + 1]?.[kind];
    if (!opened) continue;
    const candidates = [ev.at];
    for (const next of events.slice(i + 1)) {
      if (next.op === "newLeg" || next.op === "takeoffAgain" || next.op === "undoLeg") break;
      if (next.op === "time" && next.kind === kind) candidates.push(next.at);
    }
    if (candidates.some((at) => new Date(at).getTime() === new Date(opened).getTime())) return i;
  }
  return -1;
}

/** Eventi ancora da inviare (senza errore definitivo). */
export const pendingCount = (events: QueuedEvent[]) => events.filter((e) => !e.error).length;

const BACKOFF_STEPS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
/** Attesa prima del prossimo tentativo, con tetto di un minuto. */
export const backoffMs = (failures: number) => BACKOFF_STEPS_MS[Math.min(Math.max(failures, 0), BACKOFF_STEPS_MS.length - 1)];
