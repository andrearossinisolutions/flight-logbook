"use client";

import { useReducer } from "react";
import {
  formatClock,
  formatDisplay,
  initialKeypadState,
  keypadReducer,
  parseReport,
} from "@/lib/acars-report";

type Props = {
  /** Istante corrente (corretto con l'offset del server), aggiornato ogni secondo dal pannello. */
  now: Date;
  pending: boolean;
  onConfirm: (at: Date) => void;
  onCancel: () => void;
};

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export function AcarsKeypad({ now, pending, onConfirm, onCancel }: Props) {
  const [state, dispatch] = useReducer(keypadReducer, undefined, initialKeypadState);
  const parsed = parseReport(state, now);
  const display = formatDisplay(state);

  return (
    <div className="acars-keypad" role="dialog" aria-label="Imposta riporto">
      <div className="acars-keypad-screen" aria-live="polite">
        <span className={"acars-keypad-value" + (state.pristine ? " selected" : "")}>
          {display || "--"}
        </span>
        <span className="acars-keypad-unit">{state.digits.length > 2 ? "orario" : "min"}</span>
      </div>
      <div className="acars-keypad-preview">
        {parsed.valid && parsed.at && parsed.minutes !== null
          ? `tra ${parsed.minutes} min → alle ${formatClock(parsed.at)}`
          : parsed.reason ?? "Digita minuti (2 cifre) o orario (4 cifre)"}
      </div>
      <div className="acars-keypad-grid">
        {KEYS.map((k) => (
          <button key={k} type="button" className="acars-key" onClick={() => dispatch({ type: "digit", digit: k })}>
            {k}
          </button>
        ))}
        <button type="button" className="acars-key acars-key-clear" onClick={() => dispatch({ type: "clear" })}>
          Canc
        </button>
        <button type="button" className="acars-key" onClick={() => dispatch({ type: "digit", digit: "0" })}>
          0
        </button>
        <button
          type="button"
          className="acars-key acars-key-enter"
          disabled={!parsed.valid || pending}
          onClick={() => parsed.valid && parsed.at && onConfirm(parsed.at)}
        >
          Invio
        </button>
      </div>
      <button type="button" className="acars-cancel" onClick={onCancel}>
        Annulla
      </button>
    </div>
  );
}
