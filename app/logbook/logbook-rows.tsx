import type { ReactNode } from "react";
import Link from "next/link";
import { DeleteMovementButton } from "@/components/delete-movement-button";
import { DeleteBookingButton } from "@/components/delete-booking-button";
import {
  AirplaneIcon,
  CalendarIcon,
  CalendarPlusIcon,
  MoneyBillIcon,
  PencilIcon,
  PlusIcon,
  UsersIcon,
  FuelIcon,
} from "@/components/icons";
import { requireUser } from "@/lib/require-user";
import { eur, formatDateDisplay, formatTimeDisplay, minutesToHoursMinutes, hasTime, getRomeDateTimeParts, romeLocalDateTimeToUtcDate, formatDateTimeInput } from "@/lib/utils";
import { prisma } from "@/lib/prisma";
import { companyFlightCost, formatLiters, realBurnLiters } from "@/lib/fuel";
import { deleteRefuel } from "@/app/refuel-actions";
import { getNextEvent, getEventIcao, cleanEventTitle, parseEventDateLabel } from "@/lib/events";
import { getProgressives, type LogbookItem } from "@/lib/logbook-data";
import { deleteBookingAction, deleteCompanyPayment, deleteMovement } from "@/app/logbook/actions";

export type LogbookRowEntry = { id: string; node: ReactNode };

type LogbookUser = Awaited<ReturnType<typeof requireUser>>;

// Righe del registro movimenti: ogni elemento dei dati diventa una <tr>.
export async function buildLogbookRows(user: LogbookUser, items: LogbookItem[]): Promise<LogbookRowEntry[]> {
  const settings = user.settings;
  if (items.length === 0) return [];

  const movementItems = items.filter((i): i is Extract<LogbookItem, { kind: "movement" }> => i.kind === "movement");
  const progressives = await getProgressives(
    user.id,
    movementItems.map((i) => ({ id: i.movement.id, date: i.movement.date }))
  );

  const partnerships = await prisma.partnership.findMany({
    where: { members: { some: { userId: user.id } } },
    select: { id: true, disableSharedFund: true, aircrafts: { select: { id: true } } },
  });

  // Prenotazioni dell'utente sugli stessi aerei, per le pianificazioni della pagina (avviso e pulsante Prenota).
  const plannedMovements = movementItems.filter(
    (i) => i.movement.type === "FLIGHT" && i.movement.isDraft && i.movement.flight?.partnershipAircraftId
  );
  let bookings: { aircraftId: string; startTime: Date; endTime: Date }[] = [];
  if (plannedMovements.length > 0) {
    const aircraftIds = [...new Set(plannedMovements.map((i) => i.movement.flight!.partnershipAircraftId as string))];
    const starts = plannedMovements.map((i) => i.movement.date.getTime());
    const ends = plannedMovements.map((i) => i.movement.date.getTime() + i.movement.flight!.durationMinutes * 60 * 1000);
    bookings = await prisma.partnershipBooking.findMany({
      where: {
        userId: user.id,
        aircraftId: { in: aircraftIds },
        startTime: { lt: new Date(Math.max(...ends)) },
        endTime: { gt: new Date(Math.min(...starts)) },
      },
      select: { aircraftId: true, startTime: true, endTime: true },
    });
  }

  return items.map((item) => ({ id: item.id, node: renderItem(item) }));

  function renderItem(item: LogbookItem): ReactNode {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const isFutureMovement = item.date > now;


    if ("fuelLog" in item) {
      const log = item.fuelLog;
      const canDeleteLog =
        log.userId === user.id || log.partnership.members[0]?.role === "ADMIN";
      const authorName = log.user ? (log.user.fullName || log.user.email) : "Utente rimosso";
      return (
        <tr key={item.id}>
          <td>
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              <CalendarIcon />
              <span>{formatDateDisplay(item.date)}</span>
            </div><br />
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              🕒 <span>{formatTimeDisplay(item.date)}</span>
            </div>
          </td>

          <td>
            <div className="inline-meta">
              <span style={{ fontSize: "16px", display: "inline-block", lineHeight: 1 }}>⛽</span>
              <span>{log.kind === "TANKS" ? "Rifornimento taniche" : "Rifornimento aereo"}</span>
            </div>
          </td>

          <td>
            <div className="grid grid-2">
              <div>
                <div className="muted">
                  ✈️ {log.aircraft.registration} ({log.aircraft.type})
                </div>
                <div style={{ fontSize: "0.8rem", marginTop: 2 }}>
                  Società: <span className="pill" style={{ fontSize: "0.72rem", backgroundColor: "var(--border)", padding: "2px 6px", borderRadius: 6 }}>{log.partnership.name}</span>
                </div>
              </div>
              <div style={{ fontSize: "0.85rem" }}>
                <div>
                  Taniche: {log.tanksBeforeLiters !== null ? `${formatLiters(log.tanksBeforeLiters)} → ` : ""}{formatLiters(log.tanksAfterLiters)}
                  {log.kind === "TANKS" && log.filledLiters !== null ? ` (+${formatLiters(log.filledLiters)})` : ""}
                </div>
                {log.kind !== "TANKS" && (
                  <div>Aereo: {log.aircraftBeforeLiters !== null ? `${formatLiters(log.aircraftBeforeLiters)} → ` : ""}{formatLiters(log.aircraftAfterLiters)}</div>
                )}
                {log.pricePaid !== null && <div>Prezzo pagato: € {log.pricePaid.toFixed(2)}</div>}
                <div className="muted">Registrato da {authorName}</div>
              </div>
            </div>
          </td>

          <td style={{ fontWeight: 700 }} className={log.transaction ? undefined : "muted"}>
            {log.transaction ? `€ ${Number(log.transaction.amount).toFixed(2)}` : "—"}
          </td>

          <td>
            {canDeleteLog && (
              <form action={deleteRefuel}>
                <input type="hidden" name="logId" value={log.id} />
                <DeleteMovementButton
                  iconOnly
                  label="Elimina rifornimento"
                  confirmMessage={"Sei sicuro di voler eliminare questo rifornimento?" + (log.transaction ? " Verrà eliminata anche la spesa collegata." : "") + " L'operazione non si può annullare."}
                />
              </form>
            )}
          </td>
        </tr>
      );
    }

    if ("companyPayment" in item) {
      const payment = item.companyPayment;
      const canDeletePayment =
        payment.userId === user.id || payment.partnership.members[0]?.role === "ADMIN";
      const payerName = payment.user ? (payment.user.fullName || payment.user.email) : "Utente rimosso";
      return (
        <tr key={item.id}>
          <td>
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              <CalendarIcon />
              <span>{formatDateDisplay(item.date)}</span>
            </div>
          </td>

          <td>
            <div className="inline-meta">
              <span style={{ fontSize: "16px", display: "inline-block", lineHeight: 1 }}>💶</span>
              <span>Pagamento società</span>
            </div>
          </td>

          <td>
            <div style={{ fontSize: "0.85rem" }}>
              <div>{payment.description}</div>
              <div style={{ fontSize: "0.8rem", marginTop: 2 }}>
                Società: <span className="pill" style={{ fontSize: "0.72rem", backgroundColor: "var(--border)", padding: "2px 6px", borderRadius: 6 }}>{payment.partnership.name}</span>
              </div>
              <div className="muted">Registrato da {payerName}</div>
            </div>
          </td>

          <td style={{ fontWeight: 700 }}>
            € {Number(payment.amount).toFixed(2)}
          </td>

          <td>
            {canDeletePayment && (
              <form action={deleteCompanyPayment}>
                <input type="hidden" name="transactionId" value={payment.id} />
                <DeleteMovementButton
                  iconOnly
                  label="Elimina pagamento società"
                  confirmMessage="Sei sicuro di voler eliminare questo pagamento? L'operazione non si può annullare."
                />
              </form>
            )}
          </td>
        </tr>
      );
    }

    if (item.kind === "booking") {
      const booking = item.booking;
      return (
        <tr key={booking.id}>
          <td>
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              <CalendarIcon />
              <span>{formatDateDisplay(item.date)}</span>
            </div><br />
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              🕒 <span>{formatTimeDisplay(item.date)}</span>
            </div>
          </td>

          <td>
            <div className="inline-meta">
              <span style={{ fontSize: "16px", display: "inline-block", lineHeight: 1 }}>📅</span>
              <span className={isFutureMovement ? "future-movement" : undefined}>
                Prenotazione
              </span>
            </div>
          </td>

          <td>
            <div className="grid grid-2">
              <div>
                <div className={"muted" + (isFutureMovement ? " future-movement" : "")}>
                  ✈️ {booking.aircraft.registration} ({booking.aircraft.type})
                </div>
                <div className={isFutureMovement ? "future-movement" : undefined} style={{ fontSize: "0.8rem", marginTop: 2 }}>
                  Società: <span className="pill" style={{ fontSize: "0.72rem", backgroundColor: "var(--border)", padding: "2px 6px", borderRadius: 6 }}>{booking.partnership.name}</span>
                </div>
              </div>
              <div>
                {booking.notes && <div className={isFutureMovement ? "future-movement" : undefined} style={{ fontSize: "0.85rem" }}>Note: <i>{booking.notes}</i></div>}
              </div>
            </div>
          </td>

          <td style={{ fontWeight: 700 }} className="muted">
            —
          </td>

          <td>
            <div className="row" style={{ gap: 8, flexWrap: "nowrap", whiteSpace: "nowrap" }}>
              {booking.startTime >= today && (
                <Link
                  href={`/briefing?icao=${encodeURIComponent(booking.notes || settings?.defaultBase || "LIML")}&date=${encodeURIComponent(booking.startTime.toISOString())}`}
                  className="btn secondary icon-btn"
                  style={{
                    padding: 0,
                    width: 40,
                    height: 40,
                    fontSize: "1.2rem",
                    borderRadius: 14,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    textDecoration: "none"
                  }}
                  title="Briefing Meteo"
                >
                  🌤️
                </Link>
              )}
              <Link
                href={`/new-flight?bookingId=${booking.id}`}
                className="btn icon-btn"
                style={{
                  padding: 0,
                  width: 40,
                  height: 40,
                  borderRadius: 14,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  textDecoration: "none",
                  backgroundColor: "var(--border)",
                  borderColor: "var(--border)",
                  color: "var(--text)"
                }}
                title={isFutureMovement ? "Precompila volo" : "Registra volo"}
              >
                <PlusIcon size={18} />
              </Link>
              <Link
                className="btn secondary icon-btn"
                style={{
                  padding: 0,
                  width: 40,
                  height: 40,
                  borderRadius: 14,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  textDecoration: "none"
                }}
                href={`/societa/${booking.partnershipId}?editBookingId=${booking.id}`}
                aria-label="Modifica prenotazione"
                title="Modifica prenotazione"
              >
                <PencilIcon size={18} />
              </Link>
              <form action={deleteBookingAction}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <DeleteBookingButton iconOnly />
              </form>
            </div>
          </td>
        </tr>
      );
    }

    const m = item.movement;
    return (
      <tr key={m.id}>
        <td>
          <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
            <CalendarIcon />
            <span>{formatDateDisplay(m.date)}</span>
          </div><br />
          {((m.type === "FLIGHT") || (m.type === "REMINDER" && hasTime(m.date))) &&
            <div className={"inline-meta" + (isFutureMovement ? " future-movement" : "")}>
              🕒 <span>{formatTimeDisplay(m.date)}</span>
            </div>
          }
        </td>

        <td>
          <div className="inline-meta">
            {m.type === "FLIGHT" ? (
              <AirplaneIcon />
            ) : m.type === "REMINDER" ? (
              <span style={{ fontSize: "16px", display: "inline-block", lineHeight: 1 }}>🔔</span>
            ) : (
              <MoneyBillIcon />
            )}
            <span className={isFutureMovement ? "future-movement" : undefined}>
              {m.type === "FLIGHT"
                ? m.isDraft
                  ? m.date < now
                    ? <span style={{ color: "#b91c1c" }}>Pianificazione<br />da confermare</span>
                    : "Pianificazione"
                  : flightType(m.flight)
                : m.type === "REMINDER"
                  ? "Promemoria"
                  : m.isDraft
                    ? m.date < today
                      ? <span style={{ color: "#b91c1c" }}>Pagamento<br />da confermare</span>
                      : "Scadenza"
                    : m.type === "TOPUP" && Number(m.amount) < 0
                      ? "Rettifica saldo"
                      : "Pagamento"}
            </span>
          </div>
        </td>

        <td>
          {dashboardItem(m, progressives.get(m.id) ?? { saldo: 0, minutes: 0 }, isFutureMovement, bookings)}
        </td>

        <td style={{ fontWeight: 700 }}>
          {(() => {
            if (m.type === "REMINDER") return "—";
            if (m.type === "FLIGHT" && m.flight) {
              const f = m.flight;
              const durationMinutes = f.durationMinutes;
              if (f.partnershipAircraftId) {
                const pa = f.partnershipAircraft;
                const hourlyFuelCost = pa ? Number(pa.hourlyFuelCost) : 0;
                const hourlyMaintCost = pa ? Number(pa.hourlyMaintCost) : 0;
                const hourlyEngineFund = pa ? Number(pa.hourlyEngineFund) : 0;
                const hourlyCost = hourlyFuelCost + hourlyMaintCost + hourlyEngineFund;
                // Litri reali + prezzo salvato nel volo (mai il prezzo attuale dell'aereo)
                const hasRealFuelCost =
                  !!pa && realBurnLiters(f) !== null && !!f.fuelPriceApplied && f.fuelPriceApplied > 0;

                if (hasRealFuelCost || hourlyCost > 0) {
                  const flightCost = companyFlightCost({
                    durationMinutes,
                    hourlyFuelCost,
                    hourlyMaintCost,
                    hourlyEngineFund,
                    fuel: f,
                    fuelPrice: f.fuelPriceApplied,
                    excludeFuel: !!partnerships.find((p) => p.id === pa?.partnershipId)?.disableSharedFund,
                    isWorkshop: f.isWorkshop,
                  });
                  return (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }} title="Costo orario societario">
                      <UsersIcon size={16} style={{ color: "var(--primary)" }} />
                      <span>{eur(flightCost)}</span>
                    </span>
                  );
                } else {
                  const baseAirfield = settings?.defaultBase || "LIML";
                  const region = getRegionFromIcao(baseAirfield);
                  const fuelPrice = REGIONAL_GASOLINE_PRICES[region] || 1.81;
                  const estimatedHourlyFuelCost = fuelPrice * 18;
                  const flightCost = (durationMinutes / 60) * estimatedHourlyFuelCost;
                  return (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }} title={`Stima carburante (${region}: ${fuelPrice.toFixed(2)} €/L)`}>
                      <FuelIcon size={16} />
                      <span>{eur(flightCost)}</span>
                    </span>
                  );
                }
              } else {
                return (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }} title="Prezzo noleggio">
                    <MoneyBillIcon size={16} />
                    <span>{eur(Number(f.totalCost))}</span>
                  </span>
                );
              }
            }
            return eur(Number(m.amount));
          })()}
        </td>

        <td>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start" }}>
            <div className="row" style={{ gap: 8, flexWrap: "nowrap", whiteSpace: "nowrap" }}>
              {m.type === "FLIGHT" && m.isDraft && m.date >= today && (
                <Link
                  href={`/briefing?icao=${encodeURIComponent(
                    [m.flight?.takeoffPlace, m.flight?.arrivalPlace].filter(Boolean).join(" - ") || m.notes || settings?.defaultBase || "LIML"
                  )}&date=${encodeURIComponent(m.date.toISOString())}`}
                  className="btn secondary icon-btn"
                  style={{
                    padding: 0,
                    width: 40,
                    height: 40,
                    fontSize: "1.2rem",
                    borderRadius: 14,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    textDecoration: "none"
                  }}
                  title="Briefing Meteo"
                >
                  🌤️
                </Link>
              )}

              {((m.isDraft && m.date >= today) || (m.type === "REMINDER" && m.date >= today)) ? (
                <a
                  className="btn secondary icon-btn"
                  href={buildCalendarLink(m)}
                  aria-label="Aggiungi al calendario"
                  title="Aggiungi al calendario"
                  target="_blank"
                  rel="noreferrer"
                >
                  <CalendarPlusIcon size={18} />
                </a>
              ) : null}

              {m.type === "FLIGHT" && m.isDraft && m.userId === user.id && user.acarsEnabled ? (
                <Link
                  className="btn secondary icon-btn"
                  href={`/acars/${m.id}`}
                  aria-label="Apri ACARS"
                  title="Apri ACARS"
                >
                  <AirplaneIcon size={18} />
                </Link>
              ) : null}

              <Link
                className="btn secondary icon-btn"
                href={m.type === "FLIGHT" ? `/edit-flight/${m.id}` : m.type === "REMINDER" ? `/edit-reminder/${m.id}` : `/edit-payment/${m.id}`}
                aria-label="Modifica"
                title="Modifica"
              >
                <PencilIcon size={18} />
              </Link>

              <form action={deleteMovement}>
                <input type="hidden" name="movementId" value={m.id} />
                <DeleteMovementButton
                  iconOnly
                  confirmMessage={
                    m.type === "FLIGHT" && m.flight?.partnershipAircraftId
                      ? "Sei sicuro di voler eliminare questo movimento? Se il volo ha un rifornimento in rotta registrato tra le transazioni della società, verrà rimosso anche quello."
                      : undefined
                  }
                />
              </form>
            </div>

            {m.type === "FLIGHT" && m.isDraft && m.flight?.partnershipAircraftId && (() => {
              const flightStart = new Date(m.date);
              const flightEnd = new Date(flightStart.getTime() + (m.flight.durationMinutes * 60 * 1000));
              const hasBooking = bookings.some(b => 
                b.aircraftId === m.flight?.partnershipAircraftId &&
                new Date(b.startTime) < flightEnd &&
                new Date(b.endTime) > flightStart
              );
              if (!hasBooking) {
                const bookingStart = new Date(flightStart.getTime() - 60 * 60 * 1000);
                const bookingEnd = new Date(flightEnd.getTime() + 60 * 60 * 1000);
                const startLocal = formatDateTimeInput(bookingStart);
                const endLocal = formatDateTimeInput(bookingEnd);
                const notesPrefill = m.notes ? `Volo pianificato: ${m.notes}` : "Prenotazione da volo pianificato";
                const aircraftPartnership = partnerships.find(p => 
                  p.aircrafts.some(a => a.id === m.flight?.partnershipAircraftId)
                );
                const partnershipId = aircraftPartnership?.id || "";
                const queryParams = new URLSearchParams({
                  prefillAircraftId: m.flight?.partnershipAircraftId || "",
                  prefillStartTime: startLocal,
                  prefillEndTime: endLocal,
                  prefillNotes: notesPrefill
                }).toString();

                return (
                  <Link
                    href={`/societa/${partnershipId}?${queryParams}`}
                    className="btn"
                    style={{
                      padding: "6px 12px",
                      fontSize: "0.8rem",
                      lineHeight: 1,
                      borderRadius: 8,
                      backgroundColor: "#2563eb",
                      borderColor: "#2563eb",
                      color: "white",
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      height: 38,
                      textDecoration: "none"
                    }}
                    title="Prenota l'aereo della società per questo volo"
                  >
                    📅 Prenota
                  </Link>
                );
              }
              return null;
            })()}
          </div>
        </td>
      </tr>
    );
  }
}

export async function EventProposalRow({ partnershipId, defaultBase }: { partnershipId: string; defaultBase: string }) {
  const event = await getNextEvent();
  if (!event) return null;
                const eventDate = parseEventDateLabel(event.eventDateLabel, event.pubDate) || event.pubDate || new Date();
  const cleanTitle = cleanEventTitle(event.title);
  
  const details = event.description.length > 80 
    ? event.description.substring(0, 180) + "..." 
    : event.description;
    
                  
  const bookingStart = new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate(), 6, 0);
  const bookingEnd = new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate(), 22, 0);
  const startLocal = formatDateTimeInput(bookingStart);
  const endLocal = formatDateTimeInput(bookingEnd);
  const bookingNotes = `Raduno: ${cleanTitle}`;
  const bookingParams = new URLSearchParams({
    prefillStartTime: startLocal,
    prefillEndTime: endLocal,
    prefillNotes: bookingNotes
  }).toString();
  
  const planningParams = new URLSearchParams({
    prefillDate: formatDateTimeInput(new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate(), 10, 0)),
    prefillNotes: `Volo per raduno: ${cleanTitle}`,
    prefillIsDraft: "true"
  }).toString();
  
  const eventIcao = getEventIcao(event.title, event.description) || defaultBase || "LIML";

  return (
    <tr key={`event-${event.link}`} style={{ backgroundColor: "rgba(31, 111, 91, 0.03)" }}>
      <td>
        <div className="inline-meta future-movement">
          <CalendarIcon />
          <span>{event.eventDateLabel}</span>
        </div>
      </td>

      <td>
        <div className="inline-meta">
          <span style={{ fontSize: "16px", display: "inline-block", lineHeight: 1 }}>🎉</span>
          <span className="future-movement" style={{ color: "var(--primary)" }}>
            Evento
          </span>
        </div>
      </td>

      <td>
        <div className="grid grid-2">
          <div>
            <div className="future-movement">
              {cleanTitle}
            </div>
            <div className="muted future-movement" style={{ fontSize: "0.82rem", marginTop: 4 }}>
              {details}{" "}
              <a 
                href={event.link} 
                target="_blank" 
                rel="noopener noreferrer" 
                style={{ color: "var(--primary)", textDecoration: "underline", fontWeight: 500 }}
              >
                Leggi di più
              </a>
            </div>
            <div className="future-movement" style={{ fontSize: "0.8rem", marginTop: 6 }}>
              Fonte: <span className="pill" style={{ fontSize: "0.72rem", backgroundColor: "rgba(31, 111, 91, 0.1)", color: "var(--primary)", padding: "2px 6px", borderRadius: 6, fontWeight: 500 }}>{event.sourceName}</span>
            </div>
          </div>
        </div>
      </td>

      <td style={{ fontWeight: 700 }} className="muted">
        —
      </td>

      <td>
        <div className="row" style={{ gap: 8, flexWrap: "nowrap", whiteSpace: "nowrap" }}>
          <Link
            href={`/briefing?icao=${encodeURIComponent(eventIcao)}&date=${encodeURIComponent(bookingStart.toISOString())}`}
            className="btn secondary icon-btn"
            style={{
              padding: 0,
              width: 40,
              height: 40,
              fontSize: "1.2rem",
              borderRadius: 14,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              textDecoration: "none"
            }}
            title={`Briefing Meteo per ${eventIcao}`}
          >
            🌤️
          </Link>

          <Link
            href={`/new-flight?${planningParams}`}
            className="btn icon-btn"
            style={{
              padding: 0,
              width: 40,
              height: 40,
              borderRadius: 14,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              textDecoration: "none",
              backgroundColor: "var(--border)",
              borderColor: "var(--border)",
              color: "var(--text)"
            }}
            title="Aggiungi pianificazione volo per questo evento"
          >
            <PlusIcon size={18} />
          </Link>

          {partnershipId && (
            <Link
              href={`/societa/${partnershipId}?${bookingParams}`}
              className="btn"
              style={{
                padding: "6px 12px",
                fontSize: "0.8rem",
                lineHeight: 1,
                borderRadius: 8,
                backgroundColor: "#2563eb",
                borderColor: "#2563eb",
                color: "white",
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                height: 38,
                textDecoration: "none"
              }}
              title="Prenota l'aereo della società per questo evento"
            >
              📅 Prenota
            </Link>
          )}
        </div>
      </td>
    </tr>
  );
}

function dashboardItem(item: any, progressive: { saldo: number; minutes: number }, isFutureMovement = false, bookings: any[] = []) {
  const progressiveSaldo = progressive.saldo;

  switch (item.type) {
    case "TOPUP":
      return (
        <div className="grid grid-2">
          {item.type === "TOPUP" && Number(item.amount) < 0
            ? <div className="muted" style={{ color: "#b91c1c" }}>Correzione saldo / addebito manuale</div>
            : <div className="muted" style={{ color: "green" }}>Ricarica credito</div>
          }

          <div>
            <span className={isFutureMovement ? "future-movement" : undefined}>
              Progressivo: 💶 {eur(progressiveSaldo)}
            </span>
          </div>

          {item.notes ? <div className={isFutureMovement ? "future-movement" : undefined}>Note: <i>{item.notes}</i></div> : null}
        </div>
      )
    case "SERVICE":
      return (
        <div className="grid grid-2">
          <div className="muted">
            Pagamento servizio
          </div>

          {item.notes ? <div className={isFutureMovement ? "future-movement" : undefined}>Note: <i>{item.notes}</i></div> : null}
        </div>
      )
    case "FLIGHT":
      const progressiveFlightMinutes = progressive.minutes;

      const isCompanyAircraft = !!item.flight?.partnershipAircraftId;
      let bookingWarning = null;
      if (item.isDraft && isCompanyAircraft) {
        const flightStart = new Date(item.date);
        const flightEnd = new Date(flightStart.getTime() + (item.flight.durationMinutes * 60 * 1000));
        const hasBooking = bookings.some(b => 
          b.aircraftId === item.flight?.partnershipAircraftId &&
          new Date(b.startTime) < flightEnd &&
          new Date(b.endTime) > flightStart
        );
        if (!hasBooking) {
          bookingWarning = (
            <span style={{ 
              color: "#d97706", 
              backgroundColor: "#fef3c7", 
              padding: "2px 6px", 
              borderRadius: "6px", 
              fontSize: "0.75rem",
              fontWeight: 600,
              display: "inline-block",
              marginLeft: "8px"
            }}>
              ⚠️ Senza prenotazione
            </span>
          );
        } else {
          bookingWarning = (
            <span style={{ 
              color: "#16a34a", 
              backgroundColor: "rgba(22, 163, 74, 0.1)", 
              padding: "2px 6px", 
              borderRadius: "6px", 
              fontSize: "0.75rem",
              fontWeight: 600,
              display: "inline-block",
              marginLeft: "8px"
            }}>
              ✅ Prenotato
            </span>
          );
        }
      }

      return (
        <div className="grid grid-2">
          <div>
            <div className={"muted" + (isFutureMovement ? " future-movement" : "")}>
              ✈️ {(item.flight?.aircraftRegistration ?? "I-4150") + " · "}
              ⏱️ {minutesToHoursMinutes(item.flight?.durationMinutes ?? 0)}
              {bookingWarning}
            </div>
            {(item.flight?.takeoffPlace != null || item.flight?.arrivalPlace != null) &&
              <div className={isFutureMovement ? "future-movement" : undefined}>
                🛫 {item.flight?.takeoffPlace ?? "?"}
                {item.flight?.intermediatePlaces &&
                  item.flight.intermediatePlaces.split(",").map((s: string, idx: number) => {
                    const name = s.trim();
                    const isOverflight = (item.flight?.overflightPlaces ?? "")
                      .split(",")
                      .some((o: string) => o.trim().toUpperCase() === name.toUpperCase());
                    return <span key={idx}> · {isOverflight ? "📍" : "🛬"} {name}</span>;
                  })
                }
                {" · 🛬 "}{item.flight?.arrivalPlace ?? "?"}
                {item.flight?.isWorkshop && <span className="pill" style={{ marginLeft: 8 }}>Officina</span>}
                {item.createdBy && (
                  <div style={{ marginTop: 6 }}>
                    <span className="pill" style={{ overflowWrap: "anywhere" }}>
                      Inserito da {item.createdBy.fullName || item.createdBy.email}
                    </span>
                  </div>
                )}
              </div>
            }
          </div>

          <div>
            {(() => {
              const fl = item.flight;
              if (!fl || item.isDraft) return null;
              if (fl.fuelStartLiters == null && fl.fuelEnRouteLiters == null && fl.fuelEndLiters == null && fl.fuelHangarLiters == null) return null;
              const burn = realBurnLiters(fl);
              return (
                <div className="muted">
                  ⛽ Carburante: partenza {formatLiters(fl.fuelStartLiters)}
                  {fl.fuelEnRouteLiters != null ? <> → rotta {formatLiters(fl.fuelEnRouteLiters)}</> : null}
                  {" → arrivo "}{formatLiters(fl.fuelEndLiters)}
                  {fl.fuelHangarLiters != null ? <> · in hangar {formatLiters(fl.fuelHangarLiters)}</> : null}
                  {burn !== null ? <> · consumo {formatLiters(burn)}</> : null}
                </div>
              );
            })()}
            <span className={isFutureMovement ? "future-movement" : undefined}>
              {item.isDraft ? "Bozza progressivo: " : "Progressivo: "}
              ⏱️ {minutesToHoursMinutes(progressiveFlightMinutes) + " · "}
              💶 {eur(progressiveSaldo)}
            </span>
          </div>

          {item.notes ? <div className={isFutureMovement ? "future-movement" : undefined}>Note: <i>{item.notes}</i></div> : null}
        </div>
      )
    case "REMINDER":
      const hasTimeReminder = hasTime(item.date);
      return (
        <div className="grid grid-2">
          <div>
            <div className={"muted" + (isFutureMovement ? " future-movement" : "")} style={{ display: "flex", gap: "6px", alignItems: "center" }}>
              <span>Descrizione</span>
              {hasTimeReminder && <span className="pill" style={{ background: "rgba(2, 132, 199, 0.1)", color: "#0284c7", fontSize: "0.75rem", padding: "2px 6px" }}>🕒 {formatTimeDisplay(item.date)}</span>}
            </div>
            <div className={isFutureMovement ? "future-movement" : undefined} style={{ marginTop: 4 }}>
              {item.notes}
            </div>
          </div>
        </div>
      )
  }
}

export function flightType(flight: any) {
  if (!flight) return "Volo";
  const isPartnership = !!flight.partnershipAircraftId;

  if (flight.instructorMinutes == flight.durationMinutes) {
    return "Lezione";
  } else if (flight.instructorMinutes > 0 && flight.instructorMinutes < flight.durationMinutes) {
    return isPartnership ? "Volo Società con lezione" : "Noleggio con lezione";
  }
  return isPartnership ? "Volo Società" : "Noleggio";
}

function buildCalendarLink(item: any) {
  if (item.type === "REMINDER") {
    return buildReminderCalendarLink(item);
  }

  if (item.type !== "FLIGHT") {
    return buildPaymentCalendarLink(item);
  }

  const start = new Date(item.date);
  const end = new Date(start.getTime() + (item.flight?.durationMinutes ?? 0) * 60 * 1000);

  const title = `${flightType(item.flight)} · ${item.flight?.aircraftRegistration ?? "I-4150"} (${item.flight?.aircraftType ?? "P92"})`;
  const details = [
    `Tipo: ${flightType(item.flight)}`,
    `Aeromobile: ${item.flight?.aircraftRegistration ?? "I-4150"} · ${item.flight?.aircraftType ?? "P92"}`,
    `Durata prevista: ${minutesToHoursMinutes(item.flight?.durationMinutes ?? 0)}`,
    item.notes ? `Note: ${item.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    dates: `${formatCalendarDateTime(start)}/${formatCalendarDateTime(end)}`,
    details,
  });

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function buildReminderCalendarLink(item: any) {
  const start = new Date(item.date);
  const hasTimeVal = hasTime(start);

  let dates: string;
  if (hasTimeVal) {
    const end = new Date(start.getTime() + 30 * 60 * 1000); // 30 mins
    dates = `${formatCalendarDateTime(start)}/${formatCalendarDateTime(end)}`;
  } else {
    const parts = getRomeDateTimeParts(start);
    const end = romeLocalDateTimeToUtcDate(parts.year, parts.month, parts.day + 1, 0, 0, 0);
    dates = `${formatCalendarDate(start)}/${formatCalendarDate(end)}`;
  }

  const title = item.notes && item.notes.length > 50
    ? `🔔 Promemoria: ${item.notes.substring(0, 47)}...`
    : `🔔 Promemoria: ${item.notes || ""}`;

  const details = item.notes || "";

  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    dates,
    details,
  });

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function buildPaymentCalendarLink(item: any) {
  const start = new Date(item.date);
  const parts = getRomeDateTimeParts(start);
  const end = romeLocalDateTimeToUtcDate(parts.year, parts.month, parts.day + 1, 0, 0, 0);

  const title = item.type === "SERVICE"
    ? `Scadenza pagamento servizio · ${eur(Number(item.amount))}`
    : `Scadenza pagamento · ${eur(Number(item.amount))}`;

  const details = [
    `Tipo: ${item.type === "SERVICE" ? "Pagamento servizio" : "Pagamento"}`,
    `Importo: ${eur(Number(item.amount))}`,
    item.notes ? `Note: ${item.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    dates: `${formatCalendarDate(start)}/${formatCalendarDate(end)}`,
    details,
  });

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function formatCalendarDate(date: Date) {
  const parts = getRomeDateTimeParts(date);
  const yyyy = parts.year;
  const mm = String(parts.month).padStart(2, "0");
  const dd = String(parts.day).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

function formatCalendarDateTime(date: Date) {
  const parts = getRomeDateTimeParts(date);
  const yyyy = parts.year;
  const mm = String(parts.month).padStart(2, "0");
  const dd = String(parts.day).padStart(2, "0");
  const hh = String(parts.hour).padStart(2, "0");
  const min = String(parts.minute).padStart(2, "0");
  const ss = String(parts.second).padStart(2, "0");
  return `${yyyy}${mm}${dd}T${hh}${min}${ss}`;
}

const REGIONAL_GASOLINE_PRICES: Record<string, number> = {
  "Lombardia": 1.81,
  "Piemonte": 1.80,
  "Liguria": 1.84,
  "Valle d'Aosta": 1.83,
  "Veneto": 1.79,
  "Trentino-Alto Adige": 1.86,
  "Friuli-Venezia Giulia": 1.79,
  "Emilia-Romagna": 1.82,
  "Toscana": 1.81,
  "Umbria": 1.81,
  "Marche": 1.80,
  "Lazio": 1.80,
  "Abruzzo": 1.81,
  "Molise": 1.82,
  "Campania": 1.82,
  "Puglia": 1.83,
  "Basilicata": 1.84,
  "Calabria": 1.85,
  "Sicilia": 1.84,
  "Sardegna": 1.87
};

function getRegionFromIcao(icao: string): string {
  const code = icao.trim().toUpperCase();
  
  const airportToRegion: Record<string, string> = {
    LIML: "Lombardia",
    LIME: "Lombardia",
    LIMC: "Lombardia",
    LIPO: "Lombardia",
    LIMF: "Piemonte",
    LIMW: "Valle d'Aosta",
    LIMG: "Liguria",
    LIPX: "Veneto",
    LIPZ: "Veneto",
    LIPV: "Veneto",
    LIPH: "Veneto",
    LIPU: "Veneto",
    LIPT: "Trentino-Alto Adige",
    LIPB: "Trentino-Alto Adige",
    LIPE: "Emilia-Romagna",
    LIPK: "Emilia-Romagna",
    LIPR: "Emilia-Romagna",
    LIPL: "Marche",
    LIRP: "Toscana",
    LIRS: "Toscana",
    LIRQ: "Toscana",
    LIRN: "Campania",
    LIRF: "Lazio",
    LIRA: "Lazio",
    LIRZ: "Umbria",
    LICC: "Sicilia",
    LICJ: "Sicilia",
    LIBD: "Puglia",
    LIBP: "Abruzzo",
    LICA: "Calabria",
    LIEE: "Sardegna",
    LIEO: "Sardegna",
    LIEA: "Sardegna",
    LIPA: "Friuli-Venezia Giulia"
  };

  if (airportToRegion[code]) {
    return airportToRegion[code];
  }

  const prefix3 = code.substring(0, 3);
  if (prefix3.startsWith("LIC")) return "Sicilia";
  if (prefix3.startsWith("LIE")) return "Sardegna";
  
  if (prefix3 === "LIL") return "Lombardia";
  if (prefix3 === "LID") return "Emilia-Romagna";
  if (prefix3 === "LIV") return "Veneto";
  if (prefix3 === "LIQ") return "Toscana";
  
  if (code.startsWith("LIM")) return "Lombardia";
  if (code.startsWith("LIP")) return "Veneto";
  if (code.startsWith("LIR")) return "Lazio";
  if (code.startsWith("LIB")) return "Puglia";

  return "Lombardia";
}
