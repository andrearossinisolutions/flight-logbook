import Link from "next/link";
import type { Route } from "next";
import { AppShell } from "@/components/app-shell";
import { DeleteMovementButton } from "@/components/delete-movement-button";
import { SubmitButton } from "@/components/submit-button";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/require-user";
import { formatMinutes, reliabilityLabel, windowsText, type IdeaColor } from "@/lib/flight-idea-eval";
import { evaluateIdea, type ForecastCache } from "@/lib/flight-idea-forecast";
import { formatDateDisplay, formatDateInput, minutesToHoursMinutes } from "@/lib/utils";
import { deleteFlightIdea, saveFlightIdea, toggleFlightIdeaPause } from "./actions";

export const dynamic = "force-dynamic";

const WEEKDAYS = ["Lun", "Mar", "Mer", "Gio", "Ven", "Sab", "Dom"];
const COLORS: Record<IdeaColor, { icon: string; label: string }> = {
  GREEN: { icon: "🟢", label: "Potenzialmente favorevole" },
  YELLOW: { icon: "🟡", label: "Con attenzione" },
  UNKNOWN: { icon: "⚪", label: "Dati incompleti" },
  RED: { icon: "🔴", label: "Sfavorevole" },
};

type Values = Record<string, string | string[] | undefined>;

export default async function ProssimamentePage({ searchParams }: { searchParams: Promise<Values> }) {
  const user = await requireUser();
  const params = await searchParams;
  const one = (key: string) => {
    const v = params[key];
    return Array.isArray(v) ? v[0] : v;
  };
  const error = one("error");
  const editId = one("edit");

  const [ideas, aircrafts] = await Promise.all([
    prisma.flightIdea.findMany({
      where: { userId: user.id },
      include: { movement: { select: { id: true, date: true, isDraft: true } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.partnershipAircraft.findMany({
      where: { partnership: { members: { some: { userId: user.id } } } },
      select: { id: true, registration: true, type: true },
      orderBy: { registration: "asc" },
    }),
  ]);

  const todayKey = formatDateInput(new Date());
  const cache: ForecastCache = new Map();
  const rows = await Promise.all(
    ideas.map(async (idea) => {
      const expired = !!idea.validUntil && formatDateInput(idea.validUntil) < todayKey;
      const status = idea.movement
        ? idea.movement.isDraft ? "PLANNED" : "FLOWN"
        : idea.paused ? "PAUSED" : expired ? "EXPIRED" : "OPEN";
      const days = status === "OPEN" ? await evaluateIdea(idea, todayKey, cache) : [];
      return { idea, status, days };
    })
  );

  const editing = editId ? ideas.find((i) => i.id === editId) : undefined;
  // Dopo un errore valgono i valori appena inviati, altrimenti quelli salvati.
  const value = (key: string, saved: string | number | null | undefined, fallback = "") =>
    error ? one(key) ?? "" : saved != null ? String(saved) : fallback;
  const selectedDays = new Set(
    error ? [params.weekdays ?? []].flat() : (editing?.weekdays ?? "6,7").split(",")
  );
  const formId = error ? one("id") : editing?.id;
  const formOpen = !!error || !!editing || ideas.length === 0;

  return (
    <AppShell title="Prossimamente" subtitle="Voli senza data: scegli tu quando programmarli.">
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {error && <div className="card error">⚠️ {error}</div>}

        <p className="muted" style={{ margin: 0, fontSize: "0.85rem" }}>
          Le giornate indicate sono solo un orientamento basato su previsioni (base nubi stimata): la decisione di volare spetta
          sempre al pilota. Il mercoledì ricevi al massimo una mail di riepilogo, se c&apos;è almeno una giornata favorevole.
        </p>

        <details className="card" open={formOpen} key={formId ?? "new"}>
          <summary style={{ cursor: "pointer", fontWeight: 700 }}>{formId ? "Modifica volo" : "➕ Nuovo volo"}</summary>
          <form action={saveFlightIdea} style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 16 }}>
            {formId && <input type="hidden" name="id" value={formId} />}
            <div className="field">
              <label htmlFor="title">Titolo (facoltativo)</label>
              <input className="input" id="title" name="title" maxLength={100} defaultValue={value("title", editing?.title)} />
            </div>
            <div className="grid grid-2">
              <div className="field">
                <label htmlFor="takeoffPlace">Partenza</label>
                <input className="input" id="takeoffPlace" name="takeoffPlace" required defaultValue={value("takeoffPlace", editing?.takeoffPlace, user.settings?.defaultBase ?? "")} />
              </div>
              <div className="field">
                <label htmlFor="arrivalPlace">Destinazione</label>
                <input className="input" id="arrivalPlace" name="arrivalPlace" required defaultValue={value("arrivalPlace", editing?.arrivalPlace)} />
              </div>
            </div>
            <div className="field">
              <label htmlFor="intermediatePlaces">Tappe all&apos;andata, separate da virgola (facoltative)</label>
              <input className="input" id="intermediatePlaces" name="intermediatePlaces" defaultValue={value("intermediatePlaces", editing?.intermediatePlaces)} />
            </div>
            <div className="grid grid-3">
              <div className="field">
                <label htmlFor="outboundMinutes">Andata (minuti)</label>
                <input className="input" id="outboundMinutes" name="outboundMinutes" type="number" inputMode="numeric" min={5} max={600} required defaultValue={value("outboundMinutes", editing?.outboundMinutes)} />
              </div>
              <div className="field">
                <label htmlFor="returnMinutes">Ritorno (minuti, 0 = sola andata)</label>
                <input className="input" id="returnMinutes" name="returnMinutes" type="number" inputMode="numeric" min={0} max={600} required defaultValue={value("returnMinutes", editing?.returnMinutes)} />
              </div>
              <div className="field">
                <label htmlFor="stopMinutes">Sosta (minuti)</label>
                <input className="input" id="stopMinutes" name="stopMinutes" type="number" inputMode="numeric" min={0} max={600} required defaultValue={value("stopMinutes", editing?.stopMinutes, "60")} />
              </div>
            </div>
            <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexWrap: "wrap", gap: 12 }}>
              <legend style={{ fontWeight: 600, fontSize: "0.95rem", marginBottom: 8 }}>Giorni possibili</legend>
              {WEEKDAYS.map((label, i) => (
                <label key={label} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <input type="checkbox" name="weekdays" value={i + 1} defaultChecked={selectedDays.has(String(i + 1))} />
                  {label}
                </label>
              ))}
            </fieldset>
            <div className="grid grid-3">
              <div className="field">
                <label htmlFor="dayPart">Fascia di partenza</label>
                <select className="select" id="dayPart" name="dayPart" defaultValue={value("dayPart", editing?.dayPart, "ANY")}>
                  <option value="ANY">Qualsiasi</option>
                  <option value="MORNING">Mattina</option>
                  <option value="AFTERNOON">Pomeriggio</option>
                </select>
              </div>
              {aircrafts.length > 0 && (
                <div className="field">
                  <label htmlFor="partnershipAircraftId">Aereo di società</label>
                  <select className="select" id="partnershipAircraftId" name="partnershipAircraftId" defaultValue={value("partnershipAircraftId", editing?.partnershipAircraftId)}>
                    <option value="">Nessuno</option>
                    {aircrafts.map((a) => (
                      <option key={a.id} value={a.id}>{a.registration} ({a.type})</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="field">
                <label htmlFor="validUntil">Valido fino al (facoltativo)</label>
                <input className="input" id="validUntil" name="validUntil" type="date" defaultValue={value("validUntil", editing?.validUntil ? formatDateInput(editing.validUntil) : null)} />
              </div>
            </div>
            <div className="field">
              <label htmlFor="notes">Note</label>
              <textarea className="textarea" id="notes" name="notes" maxLength={1000} defaultValue={value("notes", editing?.notes)} />
            </div>
            <div className="row">
              <SubmitButton>Salva</SubmitButton>
              {formId && <Link href={"/prossimamente" as Route} className="btn secondary">Annulla</Link>}
            </div>
          </form>
        </details>

        {rows.map(({ idea, status, days }) => {
          const firstGreen = days?.find((d) => d.color === "GREEN" && d.windows.length > 0);
          const route = [idea.takeoffPlace, ...(idea.intermediatePlaces?.split(",") ?? []), idea.arrivalPlace].join(" → ");
          return (
            <div key={idea.id} className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: "1.05rem" }}>{idea.title || route}</div>
                <div className="muted" style={{ fontSize: "0.85rem" }}>
                  {idea.title ? `${route} · ` : ""}
                  andata {minutesToHoursMinutes(idea.outboundMinutes)}
                  {idea.returnMinutes > 0
                    ? `, sosta ${minutesToHoursMinutes(idea.stopMinutes)}, ritorno ${minutesToHoursMinutes(idea.returnMinutes)}`
                    : " (sola andata)"}
                  {" · "}
                  {idea.weekdays.split(",").map((d) => WEEKDAYS[Number(d) - 1]).join(", ")}
                </div>
                {idea.notes && <div style={{ fontSize: "0.85rem", marginTop: 4, whiteSpace: "pre-wrap" }}>{idea.notes}</div>}
              </div>

              {status === "PAUSED" && <span className="muted">⏸️ In pausa</span>}
              {status === "EXPIRED" && <span className="muted">Scaduto</span>}
              {status === "FLOWN" && <span className="muted">✅ Volato il {formatDateDisplay(idea.movement!.date)}</span>}
              {status === "PLANNED" && (
                <span>
                  📅 Programmato il {formatDateDisplay(idea.movement!.date)} ·{" "}
                  <Link href={`/edit-flight/${idea.movement!.id}` as Route} style={{ textDecoration: "underline" }}>apri il volo</Link>
                </span>
              )}
              {status === "OPEN" && days === null && <span className="muted">Previsioni non disponibili al momento, riprova più tardi.</span>}
              {status === "OPEN" && days?.length === 0 && <span className="muted">Nessuno dei giorni scelti nei prossimi 7 giorni.</span>}
              {days?.map((day) => (
                <div key={day.date} style={{ fontSize: "0.9rem" }}>
                  {COLORS[day.color].icon} <strong>{formatDateDisplay(`${day.date}T12:00:00Z`)}</strong> · {COLORS[day.color].label}
                  {day.color !== "RED" && day.windows.length > 0 ? ` · partenza ${windowsText(day.windows)}` : ""}
                  <span className="muted"> · affidabilità {reliabilityLabel(todayKey, day.date)}</span>
                  {day.color !== "GREEN" && day.reasons.length > 0 && (
                    <div className="muted" style={{ fontSize: "0.8rem" }}>{day.reasons.slice(0, 4).join(", ")}</div>
                  )}
                </div>
              ))}

              {(status === "OPEN" || status === "PAUSED" || status === "EXPIRED") && (
                <form action="/new-flight" method="get" className="row">
                  <input type="hidden" name="flightIdeaId" value={idea.id} />
                  <input type="hidden" name="prefillIsDraft" value="true" />
                  <input
                    className="input"
                    style={{ width: "auto", flex: "1 1 200px" }}
                    type="datetime-local"
                    name="prefillDate"
                    aria-label="Giorno e ora di partenza"
                    required
                    min={`${todayKey}T00:00`}
                    defaultValue={firstGreen ? `${firstGreen.date}T${formatMinutes(firstGreen.windows[0].from)}` : undefined}
                  />
                  <button type="submit" className="btn">Programma</button>
                </form>
              )}

              <div className="row">
                {(status === "OPEN" || status === "PAUSED" || status === "EXPIRED") && (
                  <>
                    <Link href={`/prossimamente?edit=${idea.id}` as Route} className="btn secondary">Modifica</Link>
                    <form action={toggleFlightIdeaPause}>
                      <input type="hidden" name="id" value={idea.id} />
                      <SubmitButton className="btn secondary" loadingText="...">{idea.paused ? "Riattiva" : "Pausa"}</SubmitButton>
                    </form>
                  </>
                )}
                <form action={deleteFlightIdea}>
                  <input type="hidden" name="id" value={idea.id} />
                  <DeleteMovementButton confirmMessage="Eliminare questo volo da Prossimamente? Un eventuale volo già programmato resta nel logbook." />
                </form>
              </div>
            </div>
          );
        })}

        <Link href="/logbook" className="muted">← Torna al logbook</Link>
      </div>
    </AppShell>
  );
}
