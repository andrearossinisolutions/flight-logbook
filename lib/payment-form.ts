import { MovementType } from "@prisma/client";
import { parseRomeDateTime, formatDateInput } from "@/lib/utils";

export type PaymentFormValues = {
  movementType: "TOPUP" | "SERVICE";
  date: string;
  isDraft: boolean;
  amount: string;
  notes: string;
};

function toFloat(value: FormDataEntryValue | null, fallback = 0) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

export function parsePaymentFormData(formData: FormData) {
  const movementTypeRaw = String(formData.get("movementType") ?? "TOPUP");

  if (
    movementTypeRaw !== MovementType.TOPUP &&
    movementTypeRaw !== MovementType.SERVICE
  ) {
    throw new Error("Tipologia movimento non valida.");
  }

  const dateRaw = String(formData.get("date") ?? "");
  const amount = toFloat(formData.get("amount"));
  const notesRaw = String(formData.get("notes") ?? "").trim();

  if (!dateRaw) {
    throw new Error("La data è obbligatoria.");
  }

  if (!Number.isFinite(amount) || amount === 0) {
    throw new Error("L'importo deve essere diverso da zero.");
  }

  const date = parseRomeDateTime(dateRaw);
  if (!date) {
    throw new Error("Data pagamento non valida.");
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const paymentDate = new Date(date);
  paymentDate.setHours(0, 0, 0, 0);

  return {
    movementType: movementTypeRaw as "TOPUP" | "SERVICE",
    date,
    isDraft: paymentDate > today,
    amount,
    notes: notesRaw || null,
  };
}

export const AEROCLUB_TARGET = "AEROCLUB";

/** Destinazione del pagamento: "AEROCLUB" oppure l'id di una società. */
export function parsePaymentTarget(formData: FormData) {
  const raw = String(formData.get("paymentTarget") ?? AEROCLUB_TARGET).trim();
  return raw || AEROCLUB_TARGET;
}

/** Ramo società: solo data (no ora), importo > 0, note obbligatorie, no date future. */
export function parseCompanyPaymentFormData(formData: FormData) {
  const dateRaw = String(formData.get("date") ?? "").trim();
  const amount = toFloat(formData.get("amount"));
  const description = String(formData.get("notes") ?? "").trim();

  if (!dateRaw) throw new Error("La data è obbligatoria.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    throw new Error("Data pagamento non valida.");
  }
  if (dateRaw > formatDateInput(new Date())) {
    throw new Error("La data del pagamento non può essere nel futuro.");
  }
  const date = parseRomeDateTime(dateRaw);
  if (!date) throw new Error("Data pagamento non valida.");

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("L'importo deve essere maggiore di zero.");
  }
  if (!description) throw new Error("Le note sono obbligatorie.");

  const expenseTypeRaw = String(formData.get("companyExpenseType") ?? "");
  const expenseType: "MEMBER_EXPENSE" | "MEMBER_EXPENSE_HOURS" =
    expenseTypeRaw === "MEMBER_EXPENSE_HOURS"
      ? "MEMBER_EXPENSE_HOURS"
      : "MEMBER_EXPENSE";

  return { date, amount, description, expenseType };
}

export function buildPaymentInitialValues(args: {
  movementType: "TOPUP" | "SERVICE";
  date: Date;
  isDraft: boolean;
  amount: number | string;
  notes: string | null;
}): Partial<PaymentFormValues> {
  return {
    movementType: args.movementType,
    date: formatDateInput(args.date),
    isDraft: args.isDraft,
    amount: String(Number(args.amount)),
    notes: args.notes ?? "",
  };
}
