import { prisma } from "@/lib/prisma";

// ---------------------------------------------------------------------------
// Card della home (query aggregate invece di caricare tutti i movimenti)
// ---------------------------------------------------------------------------

function toNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return Number(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

type MovementWhere = NonNullable<Parameters<typeof prisma.movement.aggregate>[0]>["where"];

async function sumAmount(where: MovementWhere): Promise<number> {
  const res = await prisma.movement.aggregate({ where, _sum: { amount: true } });
  return toNumber(res._sum.amount);
}

// Somma dei valori assoluti per riga: importi positivi più importi negativi cambiati di segno.
async function sumAbsAmount(where: MovementWhere): Promise<number> {
  const [pos, neg] = await Promise.all([
    sumAmount({ AND: [where ?? {}, { amount: { gt: 0 } }] }),
    sumAmount({ AND: [where ?? {}, { amount: { lt: 0 } }] }),
  ]);
  return round2(pos - neg);
}

export async function getLogbookStats(userId: string) {
  const now = new Date();
  const sixMonthsAgo = new Date(new Date().setMonth(new Date().getMonth() - 6));
  const flightBase = { userId, type: "FLIGHT" as const, isDraft: false };

  const [
    saldoRaw,
    totalCosts,
    draftCosts,
    draftFutureCosts,
    draftPastCosts,
    totalTopupsRaw,
    totalServicesRaw,
    totalFlightsCount,
    totalFlightsAgg,
    last6mCount,
    last6mAgg,
    lastFlight,
    nextFlight,
  ] = await Promise.all([
    sumAmount({ userId, type: { not: "SERVICE" }, isDraft: false }),
    sumAbsAmount({ userId, type: { not: "FLIGHT" }, isDraft: false }),
    sumAbsAmount({ userId, type: { not: "FLIGHT" }, isDraft: true }),
    sumAbsAmount({ userId, type: { not: "FLIGHT" }, isDraft: true, date: { gte: now } }),
    sumAbsAmount({ userId, type: { not: "FLIGHT" }, isDraft: true, date: { lt: now } }),
    sumAmount({ userId, type: "TOPUP", isDraft: false, amount: { gt: 0 } }),
    sumAmount({ userId, type: "SERVICE", isDraft: false, amount: { gt: 0 } }),
    prisma.movement.count({ where: flightBase }),
    prisma.flight.aggregate({
      where: { movement: flightBase },
      _sum: { durationMinutes: true, instructorMinutes: true },
    }),
    prisma.movement.count({ where: { ...flightBase, date: { gte: sixMonthsAgo } } }),
    prisma.flight.aggregate({
      where: { movement: { ...flightBase, date: { gte: sixMonthsAgo } } },
      _sum: { durationMinutes: true, instructorMinutes: true },
    }),
    prisma.movement.findFirst({
      where: flightBase,
      include: { flight: { include: { partnershipAircraft: true } } },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    }),
    prisma.movement.findFirst({
      where: { userId, type: "FLIGHT", isDraft: true, date: { gt: now } },
      include: { flight: { include: { partnershipAircraft: true } } },
      orderBy: [{ date: "asc" }, { createdAt: "desc" }],
    }),
  ]);

  const totalMinutes = totalFlightsAgg._sum.durationMinutes ?? 0;
  const totalInstructor = totalFlightsAgg._sum.instructorMinutes ?? 0;
  const last6mMinutes = last6mAgg._sum.durationMinutes ?? 0;
  const last6mInstructor = last6mAgg._sum.instructorMinutes ?? 0;

  return {
    saldo: round2(saldoRaw),
    totalCosts,
    draftCosts,
    draftFutureCosts,
    draftPastCosts,
    totalTopups: round2(totalTopupsRaw),
    totalServices: round2(totalServicesRaw),
    totalFlightsCount,
    totalFlightMinutes: totalMinutes,
    totalPICMinutes: totalMinutes - totalInstructor,
    totalInstructorMinutes: totalInstructor,
    last6mCount,
    last6mMinutes,
    last6mPICMinutes: last6mMinutes - last6mInstructor,
    last6mInstructorMinutes: last6mInstructor,
    lastFlight,
    nextFlight,
  };
}

// ---------------------------------------------------------------------------
// Registro movimenti a cursore
// ---------------------------------------------------------------------------

export const LOGBOOK_PAGE_SIZE = 30;

// Ordine globale: data decrescente, poi rango della fonte, poi id (decrescenti).
const SOURCE_RANK = { movement: 3, booking: 2, fuel: 1, company: 0 } as const;
type SourceKind = keyof typeof SOURCE_RANK;

type Cursor = { dateMs: number; rank: number; id: string };

export function encodeCursor(c: Cursor): string {
  return `${c.dateMs}|${c.rank}|${c.id}`;
}

export function decodeCursor(raw: string | null | undefined): Cursor | null {
  if (!raw) return null;
  const parts = raw.split("|");
  if (parts.length < 3) return null;
  const dateMs = Number(parts[0]);
  const rank = Number(parts[1]);
  const id = parts.slice(2).join("|");
  if (!Number.isFinite(dateMs) || !Number.isFinite(rank) || !id) return null;
  return { dateMs, rank, id };
}

// Condizione "viene dopo il cursore" nell'ordine decrescente, per una fonte con rango `rank`.
function afterCursor(field: string, rank: number, cursor: Cursor | null) {
  if (!cursor) return {};
  const d = new Date(cursor.dateMs);
  if (rank < cursor.rank) return { [field]: { lte: d } };
  if (rank > cursor.rank) return { [field]: { lt: d } };
  return { OR: [{ [field]: { lt: d } }, { [field]: d, id: { lt: cursor.id } }] };
}

function startOfToday() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function movementWhereForFilter(filter: string | undefined) {
  const today = startOfToday();
  switch (filter) {
    case "pianificazioni":
      return { type: "FLIGHT" as const, isDraft: true, date: { gte: today } };
    case "voli-passati":
      return { type: "FLIGHT" as const, isDraft: false };
    case "pagamenti":
      return { type: { in: ["TOPUP", "SERVICE"] as ("TOPUP" | "SERVICE")[] } };
    case "promemoria-futuri":
      return { type: "REMINDER" as const, date: { gte: today } };
    case "rifornimenti":
    case "prossimamente":
      return null; // nessun movimento
    default:
      return {};
  }
}

function bookingsEnabled(filter: string | undefined): { enabled: boolean; from?: Date } {
  switch (filter) {
    case undefined:
    case "":
      return { enabled: true };
    case "pianificazioni":
      return { enabled: true, from: startOfToday() };
    case "voli-passati":
    case "pagamenti":
    case "promemoria-futuri":
    case "rifornimenti":
    case "prossimamente":
      return { enabled: false };
    default:
      return { enabled: true };
  }
}

async function fetchMovements(userId: string, filter: string | undefined, cursor: Cursor | null, take: number) {
  const where = movementWhereForFilter(filter);
  if (where === null) return [];
  return prisma.movement.findMany({
    where: { userId, AND: [where, afterCursor("date", SOURCE_RANK.movement, cursor)] },
    include: {
      flight: { include: { partnershipAircraft: true } },
      createdBy: { select: { fullName: true, email: true } },
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take,
  });
}

async function fetchBookings(userId: string, filter: string | undefined, cursor: Cursor | null, take: number) {
  const cfg = bookingsEnabled(filter);
  if (!cfg.enabled) return [];

  type BookingRow = Awaited<ReturnType<typeof loadBatch>>[number];
  const loadBatch = (c: Cursor | null) =>
    prisma.partnershipBooking.findMany({
      where: {
        userId,
        AND: [cfg.from ? { startTime: { gte: cfg.from } } : {}, afterCursor("startTime", SOURCE_RANK.booking, c)],
      },
      include: { aircraft: true, partnership: true },
      orderBy: [{ startTime: "desc" }, { id: "desc" }],
      take: take + 5,
    });

  // Una prenotazione che coincide con un volo (stesso aereo, orari sovrapposti) non si mostra.
  const result: BookingRow[] = [];
  let c = cursor;
  for (let guard = 0; guard < 50 && result.length < take; guard++) {
    const batch = await loadBatch(c);
    if (batch.length === 0) break;

    const aircraftIds = [...new Set(batch.map((b) => b.aircraftId))];
    const minStart = Math.min(...batch.map((b) => b.startTime.getTime()));
    const maxEnd = Math.max(...batch.map((b) => b.endTime.getTime()));
    const flights = await prisma.movement.findMany({
      where: {
        userId,
        type: "FLIGHT",
        date: { lt: new Date(maxEnd), gt: new Date(minStart - 72 * 3600 * 1000) },
        flight: { partnershipAircraftId: { in: aircraftIds } },
      },
      select: { date: true, flight: { select: { partnershipAircraftId: true, durationMinutes: true } } },
    });

    for (const b of batch) {
      const hasMatch = flights.some((m) => {
        if (!m.flight || m.flight.partnershipAircraftId !== b.aircraftId) return false;
        const start = m.date;
        const end = new Date(start.getTime() + m.flight.durationMinutes * 60 * 1000);
        return b.startTime < end && b.endTime > start;
      });
      if (!hasMatch) result.push(b);
      if (result.length >= take) break;
    }

    const last = batch[batch.length - 1];
    if (batch.length < take + 5) break;
    c = { dateMs: last.startTime.getTime(), rank: SOURCE_RANK.booking, id: last.id };
  }
  return result.slice(0, take);
}

async function fetchFuelLogs(userId: string, filter: string | undefined, cursor: Cursor | null, take: number) {
  if (filter && filter !== "rifornimenti") return [];
  return prisma.partnershipFuelLog.findMany({
    where: {
      partnership: { members: { some: { userId } } },
      ...afterCursor("refueledAt", SOURCE_RANK.fuel, cursor),
    },
    include: {
      aircraft: { select: { registration: true, type: true } },
      partnership: {
        select: { name: true, members: { where: { userId }, select: { role: true } } },
      },
      user: { select: { fullName: true, email: true } },
      transaction: { select: { amount: true } },
    },
    orderBy: [{ refueledAt: "desc" }, { id: "desc" }],
    take,
  });
}

// Pagamenti per la società (anticipi dei soci): non legati a voli, rifornimenti o manutenzioni.
async function fetchCompanyPayments(userId: string, filter: string | undefined, cursor: Cursor | null, take: number) {
  if (filter && filter !== "pagamenti") return [];
  return prisma.partnershipTransaction.findMany({
    where: {
      type: "MEMBER_EXPENSE",
      flightId: null,
      fuelLogId: null,
      maintenanceLogId: null,
      partnership: { members: { some: { userId } } },
      ...afterCursor("date", SOURCE_RANK.company, cursor),
    },
    include: {
      partnership: {
        select: { name: true, members: { where: { userId }, select: { role: true } } },
      },
      user: { select: { fullName: true, email: true } },
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take,
  });
}

type MovementRow = Awaited<ReturnType<typeof fetchMovements>>[number];
type BookingRowT = Awaited<ReturnType<typeof fetchBookings>>[number];
type FuelRow = Awaited<ReturnType<typeof fetchFuelLogs>>[number];
type CompanyRow = Awaited<ReturnType<typeof fetchCompanyPayments>>[number];

export type LogbookItem =
  | { kind: "movement"; id: string; date: Date; movement: MovementRow }
  | { kind: "booking"; id: string; date: Date; booking: BookingRowT }
  | { kind: "fuel"; id: string; date: Date; fuelLog: FuelRow }
  | { kind: "company"; id: string; date: Date; companyPayment: CompanyRow };

function cmpItems(a: LogbookItem, b: LogbookItem) {
  const dt = b.date.getTime() - a.date.getTime();
  if (dt !== 0) return dt;
  const dr = SOURCE_RANK[b.kind] - SOURCE_RANK[a.kind];
  if (dr !== 0) return dr;
  const ia = a.id.slice(a.id.indexOf(":") + 1);
  const ib = b.id.slice(b.id.indexOf(":") + 1);
  return ia < ib ? 1 : ia > ib ? -1 : 0;
}

export async function getLogbookPage(
  userId: string,
  filter: string | undefined,
  rawCursor: string | null | undefined,
  limit = LOGBOOK_PAGE_SIZE
): Promise<{ items: LogbookItem[]; nextCursor: string | null }> {
  const cursor = decodeCursor(rawCursor);
  const take = limit + 1;

  const [movements, bookings, fuelLogs, companyPayments] = await Promise.all([
    fetchMovements(userId, filter, cursor, take),
    fetchBookings(userId, filter, cursor, take),
    fetchFuelLogs(userId, filter, cursor, take),
    fetchCompanyPayments(userId, filter, cursor, take),
  ]);

  const merged: LogbookItem[] = [
    ...movements.map((m): LogbookItem => ({ kind: "movement", id: `movement:${m.id}`, date: m.date, movement: m })),
    ...bookings.map((b): LogbookItem => ({ kind: "booking", id: `booking:${b.id}`, date: b.startTime, booking: b })),
    ...fuelLogs.map((l): LogbookItem => ({ kind: "fuel", id: `fuel:${l.id}`, date: l.refueledAt, fuelLog: l })),
    ...companyPayments.map((p): LogbookItem => ({ kind: "company", id: `company:${p.id}`, date: p.date, companyPayment: p })),
  ].sort(cmpItems);

  const items = merged.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor =
    merged.length > limit && last
      ? encodeCursor({ dateMs: last.date.getTime(), rank: SOURCE_RANK[last.kind], id: last.id.slice(last.id.indexOf(":") + 1) })
      : null;

  return { items, nextCursor };
}

// ---------------------------------------------------------------------------
// Progressivi (saldo e ore) per le righe di una pagina
// ---------------------------------------------------------------------------

// Per ogni movimento: saldo (tutti i movimenti non SERVICE, bozze incluse) e minuti di volo
// di tutti i movimenti con data <= a quella della riga, sull'intero registro (anche con filtro).
export async function getProgressives(userId: string, movements: { id: string; date: Date }[]) {
  const result = new Map<string, { saldo: number; minutes: number }>();
  if (movements.length === 0) return result;

  const times = movements.map((m) => m.date.getTime());
  const minDate = new Date(Math.min(...times));
  const maxDate = new Date(Math.max(...times));

  const [baseSaldo, baseMinutes, range] = await Promise.all([
    sumAmount({ userId, type: { not: "SERVICE" }, date: { lte: minDate } }),
    prisma.flight.aggregate({
      where: { movement: { userId, date: { lte: minDate } } },
      _sum: { durationMinutes: true },
    }),
    prisma.movement.findMany({
      where: { userId, date: { gt: minDate, lte: maxDate } },
      select: { date: true, type: true, amount: true, flight: { select: { durationMinutes: true } } },
    }),
  ]);

  const rangeSorted = range
    .map((r) => ({
      t: r.date.getTime(),
      amount: r.type === "SERVICE" ? 0 : Number(r.amount),
      minutes: r.flight?.durationMinutes ?? 0,
    }))
    .sort((a, b) => a.t - b.t);

  const baseMin = baseMinutes._sum.durationMinutes ?? 0;
  for (const m of movements) {
    const t = m.date.getTime();
    let saldo = baseSaldo;
    let minutes = baseMin;
    if (t > minDate.getTime()) {
      for (const r of rangeSorted) {
        if (r.t > t) break;
        saldo += r.amount;
        minutes += r.minutes;
      }
    }
    result.set(m.id, { saldo, minutes });
  }
  return result;
}
