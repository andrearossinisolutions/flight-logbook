// Logica pura del riporto ACARS (nessuna dipendenza da React o dal db).

export type KeypadState = { digits: string; pristine: boolean };
export type KeypadAction =
  | { type: "digit"; digit: string }
  | { type: "clear" }
  | { type: "reset" };

export const DEFAULT_REPORT_MINUTES = 30;
export const MAX_REPORT_MINUTES = 59;

export function initialKeypadState(): KeypadState {
  return { digits: "", pristine: true };
}

export function keypadReducer(state: KeypadState, action: KeypadAction): KeypadState {
  switch (action.type) {
    case "digit": {
      if (!/^[0-9]$/.test(action.digit)) return state;
      if (state.pristine) return { digits: action.digit, pristine: false };
      if (state.digits.length >= 4) return state;
      return { digits: state.digits + action.digit, pristine: false };
    }
    case "clear":
      return { digits: "", pristine: false };
    case "reset":
      return initialKeypadState();
  }
}

export type ParsedReport = {
  valid: boolean;
  kind: "minutes" | "time" | null;
  minutes: number | null;
  at: Date | null;
  reason: string | null;
};

const invalid = (reason: string | null): ParsedReport => ({
  valid: false,
  kind: null,
  minutes: null,
  at: null,
  reason,
});

export function parseReport(state: KeypadState, now: Date): ParsedReport {
  if (state.pristine) {
    return {
      valid: true,
      kind: "minutes",
      minutes: DEFAULT_REPORT_MINUTES,
      at: new Date(now.getTime() + DEFAULT_REPORT_MINUTES * 60000),
      reason: null,
    };
  }
  const d = state.digits;
  if (d.length === 0) return invalid(null);
  if (d.length === 1) return invalid("Servono almeno due cifre (minuti) o quattro (orario)");
  if (d.length === 3) return invalid("Digita un'altra cifra per l'orario (HH:MM)");
  if (d.length === 2) {
    const minutes = parseInt(d, 10);
    if (minutes < 1 || minutes > MAX_REPORT_MINUTES) {
      return invalid(`I minuti vanno da 1 a ${MAX_REPORT_MINUTES}`);
    }
    return {
      valid: true,
      kind: "minutes",
      minutes,
      at: new Date(now.getTime() + minutes * 60000),
      reason: null,
    };
  }
  const hh = parseInt(d.slice(0, 2), 10);
  const mm = parseInt(d.slice(2), 10);
  if (hh > 23 || mm > 59) return invalid("Orario non valido");
  const at = new Date(now);
  at.setHours(hh, mm, 0, 0);
  if (at.getTime() <= now.getTime()) return invalid("L'orario deve essere nel futuro");
  return {
    valid: true,
    kind: "time",
    minutes: Math.ceil((at.getTime() - now.getTime()) / 60000),
    at,
    reason: null,
  };
}

export function formatDisplay(state: KeypadState): string {
  if (state.pristine) return String(DEFAULT_REPORT_MINUTES);
  const d = state.digits;
  if (d.length <= 2) return d;
  return `${d.slice(0, 2)}:${d.slice(2)}`;
}

export type TimerLevel = "idle" | "ok" | "warn" | "due";

export function timerLevel(remainingMs: number | null): TimerLevel {
  if (remainingMs === null) return "idle";
  if (remainingMs <= 0) return "due";
  if (remainingMs <= 5 * 60000) return "warn";
  return "ok";
}

export function formatCountdown(remainingMs: number): string {
  const negative = remainingMs < 0;
  // Positivo: arrotonda per eccesso (00:00 solo allo scadere); negativo: secondi trascorsi.
  const totalSec = negative
    ? Math.floor(-remainingMs / 1000)
    : Math.ceil(remainingMs / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const body = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return negative ? `+${body}` : body;
}

export function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
