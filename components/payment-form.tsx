"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { eur, minutesToHoursMinutes, formatDateInput } from "@/lib/utils";
import { AEROCLUB_TARGET, type PaymentFormValues } from "@/lib/payment-form";
import { SubmitButton } from "./submit-button";

type PaymentFormProps = {
  mode: "create" | "edit";
  action: (formData: FormData) => void | Promise<void>;
  currentBalance: number;
  rentalRatePerHour: number;
  instructorRatePerHour: number;
  initialValues?: Partial<PaymentFormValues>;
  movementId?: string;
  submitLabel?: string;
  partnerships?: { id: string; name: string; disableSharedFund: boolean }[];
};

function buildInitialValues(
  initialValues?: Partial<PaymentFormValues>
): PaymentFormValues {
  return {
    movementType: initialValues?.movementType ?? "TOPUP",
    date: initialValues?.date ?? formatDateInput(new Date()),
    isDraft: initialValues?.isDraft ?? false,
    amount: initialValues?.amount ?? "",
    notes: initialValues?.notes ?? "",
  };
}

export default function PaymentForm({
  mode,
  action,
  currentBalance,
  rentalRatePerHour,
  instructorRatePerHour,
  initialValues,
  movementId,
  submitLabel,
  partnerships = [],
}: PaymentFormProps) {
  const initial = buildInitialValues(initialValues);

  const [movementType, setMovementType] = useState<"TOPUP" | "SERVICE">(
    initial.movementType
  );
  const [paymentTarget, setPaymentTarget] = useState(AEROCLUB_TARGET);
  const isCompany = mode === "create" && paymentTarget !== AEROCLUB_TARGET;
  const [companyExpenseType, setCompanyExpenseType] = useState<
    "MEMBER_EXPENSE" | "MEMBER_EXPENSE_HOURS"
  >("MEMBER_EXPENSE");
  const showExpenseType =
    isCompany &&
    partnerships.find((p) => p.id === paymentTarget)?.disableSharedFund === true;
  const [date, setDate] = useState(initial.date);
  const [amount, setAmount] = useState(initial.amount);
  const [notes, setNotes] = useState(initial.notes);

  const isFutureDate = useMemo(() => {
    const parsedDate = new Date(date);

    if (Number.isNaN(parsedDate.getTime())) {
      return false;
    }

    parsedDate.setHours(0, 0, 0, 0);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return parsedDate > today;
  }, [date]);

  const isTodayOrPastDate = useMemo(() => !isFutureDate, [isFutureDate]);

  const amountNumber = Number(amount || 0);
  const normalizedAmount = Number.isFinite(amountNumber) ? amountNumber : 0;

  const estimatedBalance = useMemo(
    () => currentBalance + normalizedAmount,
    [currentBalance, normalizedAmount]
  );

  const estimatedPicMinutes = useMemo(() => {
    if (estimatedBalance <= 0 || rentalRatePerHour <= 0) return 0;
    return (estimatedBalance / rentalRatePerHour) * 60;
  }, [estimatedBalance, rentalRatePerHour]);

  const estimatedInstructorMinutes = useMemo(() => {
    const fullRate = rentalRatePerHour + instructorRatePerHour;
    if (estimatedBalance <= 0 || fullRate <= 0) return 0;
    return (estimatedBalance / fullRate) * 60;
  }, [estimatedBalance, rentalRatePerHour, instructorRatePerHour]);

  const effectiveSubmitLabel = useMemo(() => {
    if (isCompany) {
      return "Registra pagamento";
    }

    if (mode === "create") {
      return isFutureDate ? "Aggiungi scadenza" : (submitLabel ?? "Salva");
    }

    if (initial.isDraft && isTodayOrPastDate) {
      return "Conferma pagamento";
    }

    return submitLabel ?? "Salva modifiche";
  }, [initial.isDraft, isCompany, isFutureDate, isTodayOrPastDate, mode, submitLabel]);

  return (
    <div className="grid grid-2">
      <div className="card">
        <form action={action} className="grid">
          {mode === "edit" && movementId ? (
            <input type="hidden" name="movementId" value={movementId} />
          ) : null}

          {mode === "create" && partnerships.length > 0 ? (
            <div className="field">
              <label htmlFor="paymentTarget">Tipo di pagamento</label>
              <select
                className="select"
                id="paymentTarget"
                name="paymentTarget"
                value={paymentTarget}
                onChange={(e) => {
                  setPaymentTarget(e.target.value);
                  setCompanyExpenseType("MEMBER_EXPENSE");
                }}
              >
                <option value={AEROCLUB_TARGET}>Pagamento AeroClub</option>
                {partnerships.map((p) => (
                  <option key={p.id} value={p.id}>
                    Pagamento società {p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {showExpenseType ? (
            <div className="field">
              <label htmlFor="companyExpenseType">Tipo di spesa</label>
              <select
                className="select"
                id="companyExpenseType"
                name="companyExpenseType"
                value={companyExpenseType}
                onChange={(e) =>
                  setCompanyExpenseType(
                    e.target.value as "MEMBER_EXPENSE" | "MEMBER_EXPENSE_HOURS"
                  )
                }
              >
                <option value="MEMBER_EXPENSE">Anticipo spesa per quota</option>
                <option value="MEMBER_EXPENSE_HOURS">
                  Anticipo spesa per ore di volo
                </option>
              </select>
            </div>
          ) : null}

          {!isCompany ? (
            <div className="field">
              <label htmlFor="movementType">Tipologia pagamento</label>
              <select
                className="select"
                id="movementType"
                name="movementType"
                value={movementType}
                onChange={(e) =>
                  setMovementType(e.target.value as "TOPUP" | "SERVICE")
                }
              >
                <option value="TOPUP">Ricarica credito</option>
                <option value="SERVICE">Pagamento servizio</option>
              </select>
            </div>
          ) : null}

          <div className="field">
            <label htmlFor="date">Data</label>
            <input
              id="date"
              name="date"
              type="date"
              className="input"
              value={date}
              placeholder="Data del pagamento"
              max={isCompany ? formatDateInput(new Date()) : undefined}
              onChange={(e) => setDate(e.target.value)}
              required
            />
          </div>

          <div className="field">
            <label htmlFor="amount">Importo</label>
            <input
              id="amount"
              name="amount"
              type="number"
              step="0.01"
              min={isCompany ? "0.01" : undefined}
              className="input"
              value={amount}
              placeholder="Inserisci un importo"
              onChange={(e) => setAmount(e.target.value)}
              required
            />
          </div>

          <div className="field">
            <label htmlFor="notes">Note</label>
            <textarea
              id="notes"
              name="notes"
              className="textarea"
              rows={4}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              required={isCompany}
              placeholder={
                isCompany
                  ? "Es. 'Assicurazione' / 'Hangar'"
                  : "'Ricarica credito' / 'Rettifica saldo precedente' / 'Pagamento servizio'"
              }
            />
          </div>

          <div className="row" style={{ gap: 12 }}>
            <SubmitButton>
              {effectiveSubmitLabel}
            </SubmitButton>

            <Link href="/logbook" className="btn secondary">
              Annulla
            </Link>
          </div>
        </form>
      </div>

      {!isCompany ? (
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Previsione saldo</h3>

        <div style={{ marginTop: 16 }}>
          <div className="muted">Saldo attuale</div>
          <div className="big-number">{eur(currentBalance)}</div>
        </div>

        <div style={{ marginTop: 16 }}>
          <div className="muted">Nuovo saldo stimato</div>
          <div className="big-number">{eur(estimatedBalance)}</div>
        </div>

        <div style={{ marginTop: 24 }}>
          <div className="muted">Nuove ore disponibili stimate</div>
          <div style={{ marginTop: 8 }}>
            PiC:{" "}
            {estimatedBalance > 0
              ? minutesToHoursMinutes(estimatedPicMinutes)
              : "0:00"}
          </div>
          <div style={{ marginTop: 4 }}>
            Istruttore:{" "}
            {estimatedBalance > 0
              ? minutesToHoursMinutes(estimatedInstructorMinutes)
              : "0:00"}
          </div>
        </div>

        <p className="muted" style={{ marginTop: 16 }}>
          Calcolato usando le tariffe correnti: noleggio {eur(rentalRatePerHour)}
          /h, istruttore {eur(instructorRatePerHour)}/h.
        </p>
      </div>
      ) : null}
    </div>
  );
}
