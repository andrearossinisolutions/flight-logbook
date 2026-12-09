"use client";

import { useState, type ReactNode } from "react";

export type SheetField = {
  key: string;
  label: string;
  kind: "int" | "time" | "cents";
  unit?: string;
  initial?: string;
  optional?: boolean;
  hint?: string;
};

type Props = {
  title: string;
  fields: SheetField[];
  submitLabel: string;
  pending: boolean;
  error: string | null;
  /** Due tasti grandi in alto (es. rifornimento con/senza taniche). */
  modes?: { key: string; label: string }[];
  mode?: string;
  onModeChange?: (key: string) => void;
  notice?: ReactNode;
  onSubmit: (values: Record<string, string>) => void;
  onCancel: () => void;
};

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

function display(field: SheetField, raw: string) {
  if (raw === "") return "--";
  if (field.kind === "time") {
    const d = raw.padStart(4, "0");
    return `${d.slice(0, 2)}:${d.slice(2)}`;
  }
  if (field.kind === "cents") return (Number(raw) / 100).toFixed(2).replace(".", ",");
  return raw;
}

/** Foglio dal basso con tastierino numerico: i campi si toccano per scegliere dove digitare. */
export function AcarsSheet({ title, fields, submitLabel, pending, error, modes, mode, onModeChange, notice, onSubmit, onCancel }: Props) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, (f.initial ?? "").replace(":", "")]))
  );
  const [active, setActive] = useState(fields[0]?.key ?? "");
  const [pristine, setPristine] = useState(true);

  const current = fields.find((f) => f.key === active) ?? fields[0];
  const maxLen = (f: SheetField | undefined) => (f?.kind === "time" ? 4 : 5);

  const press = (d: string) => {
    if (!current) return;
    setValues((v) => {
      const base = pristine ? "" : v[current.key] ?? "";
      if (base.length >= maxLen(current)) return v;
      const next = base === "0" ? d : base + d;
      return { ...v, [current.key]: next };
    });
    setPristine(false);
  };
  const clear = () => {
    if (!current) return;
    setValues((v) => ({ ...v, [current.key]: "" }));
    setPristine(false);
  };

  const missing = fields.some((f) => !f.optional && (values[f.key] ?? "") === "");
  const submit = () => {
    const out: Record<string, string> = {};
    for (const f of fields) {
      const raw = values[f.key] ?? "";
      if (f.kind === "time" && raw !== "") {
        const d = raw.padStart(4, "0");
        out[f.key] = `${d.slice(0, 2)}:${d.slice(2)}`;
      } else {
        out[f.key] = raw;
      }
    }
    onSubmit(out);
  };

  return (
    <div className="acars-overlay acars-sheet-overlay">
      <div className="acars-sheet" role="dialog" aria-label={title}>
        <div className="acars-sheet-title">{title}</div>
        {modes ? (
          <div className="acars-sheet-modes">
            {modes.map((m) => (
              <button
                key={m.key}
                type="button"
                className={"acars-mode" + (m.key === mode ? " active" : "")}
                onClick={() => onModeChange?.(m.key)}
              >
                {m.label}
              </button>
            ))}
          </div>
        ) : null}
        {notice ? <div className="acars-sheet-notice">{notice}</div> : null}
        <div className="acars-sheet-fields">
          {fields.map((f) => (
            <button
              key={f.key}
              type="button"
              className={"acars-field" + (f.key === current?.key ? " active" : "")}
              onClick={() => {
                setActive(f.key);
                setPristine(true);
              }}
            >
              <span className="acars-field-label">
                {f.label}
                {f.optional ? " (facoltativo)" : ""}
              </span>
              <span className={"acars-field-value" + (f.key === current?.key && pristine && (values[f.key] ?? "") !== "" ? " selected" : "")}>
                {display(f, values[f.key] ?? "")}
                {f.unit ? <small> {f.unit}</small> : null}
              </span>
              {f.hint ? <span className="acars-field-hint">{f.hint}</span> : null}
            </button>
          ))}
        </div>
        {error ? (
          <div className="acars-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="acars-keypad-grid acars-sheet-grid">
          {KEYS.map((k) => (
            <button key={k} type="button" className="acars-key" onClick={() => press(k)}>
              {k}
            </button>
          ))}
          <button type="button" className="acars-key acars-key-clear" onClick={clear}>
            Canc
          </button>
          <button type="button" className="acars-key" onClick={() => press("0")}>
            0
          </button>
          <button type="button" className="acars-key acars-key-enter" disabled={missing || pending} onClick={submit}>
            {submitLabel}
          </button>
        </div>
        <button type="button" className="acars-cancel" onClick={onCancel}>
          Annulla
        </button>
      </div>
    </div>
  );
}
