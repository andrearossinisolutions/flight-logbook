import { Suspense } from "react";
import Link from "next/link";
import type { Route } from "next";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { BaseSetupPrompt } from "@/components/base-setup-prompt";
import { DashboardWidgets } from "@/components/dashboard-widgets";
import { DashboardQuickActions } from "@/components/dashboard-quick-actions";
import { AcarsAutoOpen } from "@/components/acars-auto-open";
import { findAcarsAutoOpenCandidate } from "@/lib/acars-entry";
import { LogbookInfiniteList } from "@/components/logbook-infinite-list";
import { CalendarIcon } from "@/components/icons";
import { requireUser } from "@/lib/require-user";
import { eur, formatDateDisplay, minutesToHoursMinutes, medicalExamExpirationDate, medicalExamRemaining, daysFromDate, daysToDate, formatHoursToHHMM } from "@/lib/utils";
import { prisma } from "@/lib/prisma";
import { getLogbookPage, getLogbookStats } from "@/lib/logbook-data";
import { buildLogbookRows, EventProposalRow, flightType } from "@/app/logbook/logbook-rows";
import { FlightIdeaRows } from "@/app/logbook/flight-idea-rows";

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const user = await requireUser();
  const settings = user.settings;

  if (!settings?.onboardingCompleted) {
    redirect("/onboarding");
  }

  const { filter, error, success, noacars } = await searchParams;
  const acarsCandidateId = noacars === "1" ? null : await findAcarsAutoOpenCandidate(user);
  const filterVal = typeof filter === "string" && filter ? filter : undefined;
  const errorMsg = typeof error === "string" ? error : undefined;
  const successMsg = typeof success === "string" ? success : undefined;
  const onlyIdeas = filterVal === "prossimamente";
  const showIdeas = !filterVal || filterVal === "pianificazioni" || onlyIdeas;

  const [stats, page, partnerships] = await Promise.all([
    getLogbookStats(user.id),
    getLogbookPage(user.id, filterVal, null),
    prisma.partnership.findMany({
      where: { members: { some: { userId: user.id } } },
      include: { aircrafts: { include: { reminders: true } } },
    }),
  ]);

  // Ore di volo per aereo (voli confermati), per le scadenze di manutenzione.
  const aircraftIds = partnerships.flatMap((p) => p.aircrafts.map((a) => a.id));
  const flightGroups = aircraftIds.length
    ? await prisma.flight.groupBy({
        by: ["partnershipAircraftId"],
        where: { partnershipAircraftId: { in: aircraftIds }, movement: { isDraft: false } },
        _sum: { durationMinutes: true },
      })
    : [];
  const minutesByAircraft = new Map<string, number>(
    flightGroups.map((g) => [g.partnershipAircraftId as string, g._sum.durationMinutes ?? 0])
  );

  const {
    saldo,
    lastFlight,
    nextFlight,
    last6mCount,
    last6mMinutes,
    last6mPICMinutes,
    last6mInstructorMinutes,
    totalFlightsCount,
    totalFlightMinutes,
    totalPICMinutes,
    totalInstructorMinutes,
    totalCosts,
    draftCosts,
    draftFutureCosts,
    draftPastCosts,
    totalTopups,
    totalServices,
  } = stats;

  const initialRows = await buildLogbookRows(user, page.items);

  const alerts: Array<{
    partnershipId: string;
    partnershipName: string;
    aircraftRegistration: string;
    reminderDescription: string;
    isOverdue: boolean;
    labelText: string;
    detailsText: string;
  }> = [];

  for (const p of partnerships) {
    for (const a of p.aircrafts) {
      const flightMinutes = minutesByAircraft.get(a.id) ?? 0;
      const totalHours = Number(a.initialHours) + (flightMinutes / 60);
      
      for (const r of a.reminders) {
        let isOverdue = false;
        let isWarning = false;
        
        let hoursRemainingNum = Infinity;
        let daysRemainingNum = Infinity;
        
        const detailsParts: string[] = [];
        
        if (r.hoursInterval !== null && r.hoursInterval !== undefined) {
          const hoursInt = Number(r.hoursInterval);
          const nextDeadlineHours = Number(r.lastCompletedHours) + hoursInt;
          const remainingHours = nextDeadlineHours - totalHours;
          hoursRemainingNum = remainingHours;
          
          if (remainingHours <= 10) {
            isWarning = true;
          }
          if (remainingHours <= 0) {
            isOverdue = true;
          }
          
          detailsParts.push(`Scadenza a ${formatHoursToHHMM(nextDeadlineHours)} (ogni ${hoursInt}h)`);
        }
        
        if (r.monthsInterval !== null && r.monthsInterval !== undefined && r.lastCompletedDate) {
          const monthsInt = Number(r.monthsInterval);
          const nextDeadlineDate = new Date(r.lastCompletedDate);
          nextDeadlineDate.setMonth(nextDeadlineDate.getMonth() + monthsInt);
          
          const today = new Date();
          const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
          const deadlineStart = new Date(nextDeadlineDate.getFullYear(), nextDeadlineDate.getMonth(), nextDeadlineDate.getDate());
          
          const remainingDays = Math.ceil((deadlineStart.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
          daysRemainingNum = remainingDays;
          
          if (remainingDays <= 30) {
            isWarning = true;
          }
          if (remainingDays <= 0) {
            isOverdue = true;
          }
          
          const formattedDate = nextDeadlineDate.toLocaleDateString("it-IT", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric"
          });
          detailsParts.push(`Scadenza il ${formattedDate} (ogni ${monthsInt} mesi)`);
        }
        
        if (isWarning || isOverdue) {
          let labelText = "";
          const hasHours = r.hoursInterval !== null && r.hoursInterval !== undefined;
          const hasMonths = r.monthsInterval !== null && r.monthsInterval !== undefined && r.lastCompletedDate;
          
          const isHoursMoreUrgent = hasHours && (!hasMonths || (hoursRemainingNum / 10 <= daysRemainingNum / 30));
          
          if (isHoursMoreUrgent) {
            if (hoursRemainingNum <= 0) {
              labelText = `SCADUTO da ${formatHoursToHHMM(Math.abs(hoursRemainingNum))}!`;
            } else {
              labelText = `In scadenza! Mancano solo ${formatHoursToHHMM(hoursRemainingNum)}.`;
            }
          } else if (hasMonths) {
            if (daysRemainingNum <= 0) {
              const absDays = Math.abs(daysRemainingNum);
              labelText = `SCADUTO da ${absDays} giorn${absDays === 1 ? 'o' : 'i'}!`;
            } else {
              labelText = `In scadenza! Mancano solo ${daysRemainingNum} giorn${daysRemainingNum === 1 ? 'o' : 'i'}.`;
            }
          }
          
          alerts.push({
            partnershipId: p.id,
            partnershipName: p.name,
            aircraftRegistration: a.registration,
            reminderDescription: r.description,
            isOverdue,
            labelText,
            detailsText: `${r.description} · ${detailsParts.join(" o ")}`
          });
        }
      }
    }
  }

  return (
    <AppShell
      title={`Ciao${user.fullName ? `, ${user.fullName}` : ""}`}
      subtitle="Saldo, movimenti e accesso rapido a inserimento volo, ricarica e settings."
      className="dashboard-container"
    >
      <BaseSetupPrompt userId={user.id} />
      {acarsCandidateId ? <AcarsAutoOpen movementId={acarsCandidateId} /> : null}
      {errorMsg && (
        <div style={{ 
          backgroundColor: "rgba(220, 38, 38, 0.1)", 
          border: "1px solid rgba(220, 38, 38, 0.2)", 
          borderRadius: 16, 
          padding: "16px 20px", 
          color: "var(--danger)",
          marginBottom: 24,
          fontWeight: 600
        }}>
          ⚠️ {errorMsg}
        </div>
      )}
      {successMsg && (
        <div style={{ 
          backgroundColor: "rgba(22, 163, 74, 0.1)", 
          border: "1px solid rgba(22, 163, 74, 0.2)", 
          borderRadius: 16, 
          padding: "16px 20px", 
          color: "#16a34a",
          marginBottom: 24,
          fontWeight: 600
        }}>
          ✅ {successMsg}
        </div>
      )}

      {alerts.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 24 }}>
          {alerts.map((alert, i) => {
            const isOverdue = alert.isOverdue;
            const bg = isOverdue ? "rgba(180, 35, 24, 0.1)" : "#fef3c7";
            const border = isOverdue ? "1px solid var(--danger)" : "1px solid #b45309";
            const color = isOverdue ? "var(--danger)" : "#b45309";
            const icon = isOverdue ? "🚨" : "⚠️";

            return (
              <div 
                key={i} 
                style={{ 
                  backgroundColor: bg, 
                  border, 
                  borderRadius: 16, 
                  padding: "16px 20px", 
                  color,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 16
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <span style={{ fontSize: "1.5rem" }}>{icon}</span>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: "0.95rem" }}>
                      Manutenzione {alert.aircraftRegistration} ({alert.partnershipName})
                    </div>
                    <div style={{ fontSize: "0.85rem", marginTop: 2, opacity: 0.9 }}>
                      {alert.labelText} · {alert.detailsText}
                    </div>
                  </div>
                </div>
                <Link 
                  href={`/societa/${alert.partnershipId}` as Route}
                  className="btn"
                  style={{ 
                    backgroundColor: isOverdue ? "var(--danger)" : "#b45309", 
                    color: "white", 
                    padding: "8px 16px", 
                    fontSize: "0.85rem", 
                    textDecoration: "none",
                    borderRadius: 12,
                    fontWeight: 600,
                    whiteSpace: "nowrap"
                  }}
                >
                  Gestisci
                </Link>
              </div>
            );
          })}
        </div>
      )}

      <DashboardWidgets>
        <div className="card">
          <div className="muted">Saldo attuale (AeroClub)</div>
          <div className="big-number">{eur(saldo)}</div>
          <div className="muted" style={{ marginTop: 16 }}>
            Ore di volo disponibili
          </div>
          <div className="inline-meta" style={{ marginTop: 8 }}>
            🛩️ Noleggio:{" "}
            {saldo > 0
              ? minutesToHoursMinutes(
                (saldo /
                  (settings?.rentalRatePerHour
                    ? Number(settings.rentalRatePerHour)
                    : 150)) *
                60
              )
              : "0:00"}
          </div><br />
          <div className="inline-meta" style={{ marginTop: 4 }}>
            👨‍✈️ Istruttore:{" "}
            {saldo > 0
              ? minutesToHoursMinutes(
                (saldo /
                  ((settings?.instructorRatePerHour
                    ? Number(settings.instructorRatePerHour)
                    : 80))) *
                60
              )
              : "0:00"}
          </div>
        </div>

        {lastFlight && <div className="card">
          <div className="muted">Ultimo volo</div>
          <div className="medium-number">{daysFromDate(lastFlight.date)}</div>
          <div className="inline-meta" style={{ marginTop: 24 }}>
            <CalendarIcon />
            <span>{formatDateDisplay(lastFlight.date)}</span>
          </div>
          <div style={{ marginTop: 4 }}>
            {flightType(lastFlight.flight)}
          </div>
          <div style={{ marginTop: 4 }}>
            {lastFlight.flight?.aircraftRegistration ?? "I-4150"} ·{" "}
            {lastFlight.flight?.aircraftType ?? "P92"} ·{" "}
            {minutesToHoursMinutes(lastFlight.flight?.durationMinutes ?? 0)}
          </div>
        </div>}

        {nextFlight && <div className="card">
          <div className="muted">Prossimo volo</div>
          <div className="medium-number">{daysToDate(nextFlight.date)}</div>
          <div className="inline-meta" style={{ marginTop: 24 }}>
            <CalendarIcon />
            <span>{formatDateDisplay(nextFlight.date)}</span>
          </div>
          <div style={{ marginTop: 4 }}>
            {flightType(nextFlight.flight)}
          </div>
          <div style={{ marginTop: 4 }}>
            {nextFlight.flight?.aircraftRegistration ?? "I-4150"} ·{" "}
            {nextFlight.flight?.aircraftType ?? "P92"} ·{" "}
            {minutesToHoursMinutes(nextFlight.flight?.durationMinutes ?? 0)}
          </div>
        </div>}

        {last6mCount > 0 && <div className="card">
          <div className="muted">Negli ultimi 6 mesi</div>
          <div className="medium-number">{last6mCount} voli | {minutesToHoursMinutes(last6mMinutes)}</div>
          <div className="muted" style={{ marginTop: 16 }}>Di cui</div>
          <div className="inline-meta" style={{ marginTop: 8 }}>
            ⏱️ PiC: {minutesToHoursMinutes(last6mPICMinutes)}
          </div><br />
          <div className="inline-meta" style={{ marginTop: 4 }}>
            ⏱️ Istruttore: {minutesToHoursMinutes(last6mInstructorMinutes)}
          </div>
        </div>}

        <div className="card">
          <div className="muted">Da sempre</div>
          <div className="medium-number">{totalFlightsCount} voli | {minutesToHoursMinutes(totalFlightMinutes)}</div>
          <div className="muted" style={{ marginTop: 16 }}>Di cui</div>
          <div className="inline-meta" style={{ marginTop: 8 }}>
            ⏱️ PiC: {minutesToHoursMinutes(totalPICMinutes)}
          </div><br />
          <div className="inline-meta" style={{ marginTop: 4 }}>
            ⏱️ Istruttore: {minutesToHoursMinutes(totalInstructorMinutes)}
          </div>
        </div>

        {settings?.dateMedicalExam != null && <div className="card">
          <div className="muted">Scadenza visita medica</div>
          <div className="big-number">{formatDateDisplay(medicalExamExpirationDate(settings.dateMedicalExam))}</div>
          <div style={{ marginTop: 8 }}>
            Scade tra {medicalExamRemaining(settings.dateMedicalExam)}
          </div>
          <div className="inline-meta" style={{ marginTop: 32 }}>
            📅 Visita: {formatDateDisplay(settings.dateMedicalExam)}
          </div>
        </div>}

        <div className="card">
          <div className="muted">Spese registrate</div>
          <div className="big-number">{eur(totalCosts)}</div>
          <div className="muted" style={{ marginTop: 16 }}>Di cui</div>
          <div style={{ marginTop: 8 }}>Ricariche: {eur(totalTopups)}</div>
          <div style={{ marginTop: 4 }}>Servizi: {eur(totalServices)}</div>
        </div>

        <div className="card">
          <div className="muted">Spese in scadenza</div>
          <div className="big-number">{eur(draftCosts)}</div>
          <div className="muted" style={{ marginTop: 16 }}>Di cui</div>
          <div style={{ marginTop: 8 }}>Futuri: {eur(draftFutureCosts)}</div>
          <div style={{ marginTop: 4 }}>Da confermare: {eur(draftPastCosts)}</div>
        </div>
      </DashboardWidgets>


      <div className="between dashboard-registry-header" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>Registro movimenti</h2>
      </div>

      <Suspense fallback={<div className="quick-actions-wrap" style={{ height: 52 }} />}>
        <DashboardQuickActions hasPartnership={partnerships.length > 0} />
      </Suspense>

      <div className="card dashboard-registry-table" style={{ overflowX: "auto" }}>
        <table className="table">
          <thead>
            <tr>
              <th>Data</th>
              <th>Tipo</th>
              <th>Dettagli</th>
              <th>Costo</th>
              <th>Azioni</th>
            </tr>
          </thead>
          <tbody>
            {showIdeas && (
              <Suspense
                fallback={
                  <tr>
                    <td colSpan={5} className="muted">Caricamento di Prossimamente…</td>
                  </tr>
                }
              >
                <FlightIdeaRows userId={user.id} showEmpty={onlyIdeas} />
              </Suspense>
            )}

            {initialRows.length === 0 && !onlyIdeas ? (
              <tr>
                <td colSpan={5} className="muted">
                  Nessun movimento o prenotazione trovato.
                </td>
              </tr>
            ) : null}

            {!onlyIdeas && (
              <Suspense fallback={null}>
                <EventProposalRow
                  partnershipId={partnerships[0]?.id ?? ""}
                  defaultBase={settings?.defaultBase || "LIML"}
                />
              </Suspense>
            )}

            <LogbookInfiniteList
              key={`${filterVal ?? ""}:${Date.now()}`}
              filter={filterVal}
              initialRows={initialRows}
              initialCursor={page.nextCursor}
            />
          </tbody>
        </table>
      </div>
    </AppShell>
  );
}
