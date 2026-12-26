// Blocco «Prossimamente» in cima al registro: solo voli non ancora programmati.
import Link from "next/link";
import type { Route } from "next";
import { CalendarIcon, PencilIcon, PlusIcon } from "@/components/icons";
import { DeleteMovementButton } from "@/components/delete-movement-button";
import { deleteFlightIdea, toggleFlightIdeaPause } from "@/app/prossimamente/actions";
import { prisma } from "@/lib/prisma";
import { formatMinutes, reliabilityLabel, windowsText, type DayResult, type IdeaColor } from "@/lib/flight-idea-eval";
import { evaluateIdea, type ForecastCache } from "@/lib/flight-idea-forecast";
import { routePlaces } from "@/lib/route-places";
import { formatDateInput, minutesToHoursMinutes } from "@/lib/utils";

const PAGE_CACHE_MS = 60 * 60 * 1000;

const COLORS: Record<IdeaColor, { icon: string; label: string }> = {
  GREEN: { icon: "🟢", label: "Potenzialmente favorevole" },
  YELLOW: { icon: "🟡", label: "Con attenzione" },
  UNKNOWN: { icon: "⚪", label: "Dati incompleti" },
  RED: { icon: "🔴", label: "Sfavorevole" },
};

const shortDay = (dateKey: string) =>
  new Intl.DateTimeFormat("it-IT", { timeZone: "UTC", weekday: "short", day: "numeric", month: "numeric" }).format(
    new Date(`${dateKey}T12:00:00Z`)
  );

const programHref = (ideaId: string, date?: string) =>
  `/new-flight?flightIdeaId=${ideaId}&prefillIsDraft=true${date ? `&prefillDate=${encodeURIComponent(date)}` : ""}` as Route;

export async function FlightIdeaRows({ userId, showEmpty }: { userId: string; showEmpty: boolean }) {
  const ideas = await prisma.flightIdea.findMany({
    where: { userId, movementId: null },
    orderBy: { createdAt: "desc" },
  });

  if (ideas.length === 0) {
    return showEmpty ? (
      <tr>
        <td colSpan={5} className="muted">
          Nessun volo in Prossimamente: pianifica un volo e spunta «Prossimamente (senza data)».
        </td>
      </tr>
    ) : null;
  }

  const todayKey = formatDateInput(new Date());
  const cache: ForecastCache = new Map();
  const rows = await Promise.all(
    ideas.map(async (idea) => {
      const expired = !!idea.validUntil && formatDateInput(idea.validUntil) < todayKey;
      const active = !idea.paused && !expired;
      const days = active ? await evaluateIdea(idea, todayKey, cache, { maxAgeMs: PAGE_CACHE_MS }) : [];
      return { idea, expired, active, days };
    })
  );

  return (
    <>
      {rows.map(({ idea, expired, active, days }) => {
        const dim = active ? undefined : { opacity: 0.55 };
        const route = routePlaces(idea).join(" → ");
        const good = (days ?? []).filter((d): d is DayResult => d.color === "GREEN" || d.color === "YELLOW");
        return (
          <tr key={`idea-${idea.id}`} style={{ backgroundColor: "rgba(31, 111, 91, 0.03)" }}>
            <td style={dim}>
              <div className="inline-meta future-movement">
                <CalendarIcon />
                <span>Prossimamente</span>
              </div>
            </td>
            <td style={dim}>
              <span className="future-movement" style={{ color: "var(--primary)" }}>
                {idea.paused ? "⏸️ In pausa" : expired ? "Scaduto" : "🗓️ Da programmare"}
              </span>
            </td>
            <td style={dim}>
              <div className="future-movement">{route}{idea.returnMinutes > 0 ? " e ritorno" : ""}</div>
              <div className="muted future-movement" style={{ fontSize: "0.82rem", marginTop: 4 }}>
                {idea.returnMinutes > 0
                  ? `Andata ${minutesToHoursMinutes(idea.outboundMinutes)}, ritorno ${minutesToHoursMinutes(idea.returnMinutes)}`
                  : `Durata ${minutesToHoursMinutes(idea.outboundMinutes)}`}
              </div>
              {days === null && (
                <div className="muted" style={{ fontSize: "0.82rem", marginTop: 6 }}>
                  Previsioni non disponibili al momento.
                </div>
              )}
              {active && days !== null && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                  {good.map((day) => (
                    <Link
                      key={day.date}
                      href={programHref(idea.id, `${day.date}T${formatMinutes(day.windows[0].from)}`)}
                      className="pill"
                      style={{ fontSize: "0.78rem", minHeight: 32 }}
                      title={`Programma: partenza ${windowsText(day.windows)}`}
                    >
                      {COLORS[day.color].icon} {shortDay(day.date)}
                    </Link>
                  ))}
                  {good.length === 0 && (
                    <span className="muted" style={{ fontSize: "0.82rem" }}>Nessuna giornata favorevole in vista.</span>
                  )}
                </div>
              )}
              {((days?.length ?? 0) > 0 || idea.notes) && (
                <details style={{ marginTop: 6, fontSize: "0.82rem" }}>
                  <summary style={{ cursor: "pointer" }}>Dettaglio</summary>
                  {days?.map((day) => (
                    <div key={day.date} style={{ marginTop: 6 }}>
                      {COLORS[day.color].icon} <strong>{shortDay(day.date)}</strong> · {COLORS[day.color].label}
                      {day.color !== "RED" && day.windows.length > 0 ? ` · partenza ${windowsText(day.windows)}` : ""}
                      <span className="muted"> · affidabilità {reliabilityLabel(todayKey, day.date)}</span>
                      {day.color !== "GREEN" && day.reasons.length > 0 && (
                        <div className="muted">{day.reasons.slice(0, 4).join(", ")}</div>
                      )}
                    </div>
                  ))}
                  {idea.notes && <div style={{ marginTop: 6, whiteSpace: "pre-wrap" }}>{idea.notes}</div>}
                  <div className="muted" style={{ marginTop: 6 }}>
                    Indicazione da previsioni (base nubi stimata): decide sempre il pilota.
                  </div>
                </details>
              )}
            </td>
            <td style={{ fontWeight: 700, ...dim }} className="muted">
              —
            </td>
            <td>
              <div className="row-actions">
                <div className="row-actions-main">
                  <Link href={programHref(idea.id)} className="row-action row-action-fly" title="Programma il volo">
                    <span className="row-action-icon"><PlusIcon size={18} /></span>
                    <span>Programma</span>
                  </Link>
                </div>
                <div className="row-actions-secondary">
                  <Link href={`/new-flight?flightIdeaId=${idea.id}&edit=1&prefillIsDraft=true` as Route} className="row-action" title="Modifica">
                    <span className="row-action-icon"><PencilIcon size={18} /></span>
                    <span>Modifica</span>
                  </Link>
                  <form action={toggleFlightIdeaPause}>
                    <input type="hidden" name="id" value={idea.id} />
                    <button type="submit" className="row-action">
                      <span className="row-action-icon">{idea.paused ? "▶️" : "⏸️"}</span>
                      <span>{idea.paused ? "Riattiva" : "Pausa"}</span>
                    </button>
                  </form>
                  <form action={deleteFlightIdea}>
                    <input type="hidden" name="id" value={idea.id} />
                    <DeleteMovementButton labeled confirmMessage="Eliminare questo volo da Prossimamente?" />
                  </form>
                </div>
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}
