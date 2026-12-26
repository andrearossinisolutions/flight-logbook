// Riepilogo settimanale delle giornate potenzialmente favorevoli per i voli «Prossimamente».
import { prisma } from "@/lib/prisma";
import { sendUserEmail } from "@/lib/mail";
import { addDays, isoWeekday, reliabilityLabel, windowsText, type DayResult } from "@/lib/flight-idea-eval";
import { evaluateIdea, type ForecastCache } from "@/lib/flight-idea-forecast";
import { formatDateInput, getRomeDateTimeParts, romeLocalDateTimeToUtcDate } from "@/lib/utils";

const DIGEST_HOUR = 9;
const WEDNESDAY = 3;

const DISCLAIMER =
  "Indicazione automatica basata su previsioni: non è un'autorizzazione né un go/no-go. " +
  "La decisione di volare spetta sempre al pilota, dopo aver controllato METAR, TAF, NOTAM e condizioni reali. " +
  "La base delle nubi è stimata.";

export type DigestEntry = { title: string; route: string; days: DayResult[] };

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function dayLabel(dateKey: string) {
  return new Intl.DateTimeFormat("it-IT", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(
    new Date(`${dateKey}T12:00:00Z`)
  );
}

function dayLine(day: DayResult, todayKey: string) {
  const icon = day.color === "GREEN" ? "🟢" : "🟡";
  const reasons = day.color === "YELLOW" && day.reasons.length ? ` (attenzione: ${day.reasons.join(", ")})` : "";
  return `${icon} ${dayLabel(day.date)}: partenza ${windowsText(day.windows)}${reasons} · affidabilità ${reliabilityLabel(todayKey, day.date)}`;
}

export function buildFlightIdeaEmail(entries: DigestEntry[], todayKey: string) {
  const pageUrl = `${process.env.APP_URL || "http://localhost:3000"}/logbook?filter=prossimamente`;
  const subject = "Flight Logbook · Giornate potenzialmente favorevoli per i tuoi prossimi voli";

  const text = [
    "Giornate potenzialmente favorevoli per i voli in «Prossimamente»",
    ...entries.map((e) => [`${e.title} (${e.route})`, ...e.days.map((d) => `- ${dayLine(d, todayKey)}`)].join("\n")),
    DISCLAIMER,
    `Apri Prossimamente: ${pageUrl}`,
  ].join("\n\n");

  const cards = entries
    .map(
      (e) => `
        <div style="margin: 0 0 14px; padding: 18px; border: 1px solid #dbe5f0; border-radius: 20px; background: #ffffff;">
          <div style="font-size: 17px; font-weight: 800; margin-bottom: 4px;">${escapeHtml(e.title)}</div>
          <div style="font-size: 13px; color: #4c5f76; margin-bottom: 10px;">${escapeHtml(e.route)}</div>
          ${e.days.map((d) => `<div style="font-size: 14px; line-height: 1.6; margin-top: 6px;">${escapeHtml(dayLine(d, todayKey))}</div>`).join("")}
        </div>`
    )
    .join("");

  const html = `
    <div style="margin: 0; padding: 32px 16px; background: #edf3f8; font-family: Inter, 'Segoe UI', Arial, sans-serif; color: #17324d;">
      <div style="max-width: 640px; margin: 0 auto;">
        <h2 style="margin: 0 0 16px;">Giornate potenzialmente favorevoli</h2>
        ${cards}
        <p style="font-size: 12px; line-height: 1.6; color: #4c5f76;">${escapeHtml(DISCLAIMER)}</p>
        <p><a href="${escapeHtml(pageUrl)}" style="display: inline-block; background-color: #16a34a; color: #ffffff; padding: 10px 16px; font-size: 14px; font-weight: 700; text-decoration: none; border-radius: 8px;">Apri Prossimamente</a></p>
      </div>
    </div>
  `;

  return { subject, text, html };
}

/**
 * Dal mercoledì alle 09:00 (ora di Roma); se fallisce si riprova nei giorni seguenti, fino a domenica.
 * Una valutazione riuscita per settimana e per utente, con al massimo una mail.
 */
export async function sendFlightIdeaDigests(now = new Date()) {
  // Due tick sovrapposti non devono inviare la stessa mail due volte.
  if (digestRunning) return;
  digestRunning = true;
  try {
    await runFlightIdeaDigests(now);
  } finally {
    digestRunning = false;
  }
}

let digestRunning = false;

async function runFlightIdeaDigests(now: Date) {
  const todayKey = formatDateInput(now);
  const weekday = isoWeekday(todayKey);
  if (weekday < WEDNESDAY || (weekday === WEDNESDAY && getRomeDateTimeParts(now).hour < DIGEST_HOUR)) return;

  const wednesdayKey = addDays(todayKey, WEDNESDAY - weekday);
  const [year, month, day] = wednesdayKey.split("-").map(Number);
  const wednesdayRun = romeLocalDateTimeToUtcDate(year, month, day, DIGEST_HOUR);

  const ideas = await prisma.flightIdea.findMany({
    // Le idee create dopo il mercoledì aspettano la settimana successiva.
    where: { paused: false, movementId: null, createdAt: { lte: wednesdayRun } },
    orderBy: [{ userId: "asc" }, { createdAt: "asc" }],
  });

  const cache: ForecastCache = new Map();

  for (const userId of new Set(ideas.map((i) => i.userId))) {
    try {
      const jobKey = `flight-idea-digest-${userId}-${wednesdayKey}`;
      if (await prisma.dailyJobState.findUnique({ where: { key: jobKey } })) continue;

      const entries: DigestEntry[] = [];
      const evaluated: string[] = [];
      const notified: string[] = [];
      let failed = false;

      for (const idea of ideas.filter((i) => i.userId === userId)) {
        if (idea.validUntil && formatDateInput(idea.validUntil) < todayKey) continue;
        const results = await evaluateIdea(idea, todayKey, cache);
        if (!results) {
          failed = true;
          continue;
        }
        evaluated.push(idea.id);
        const days = results.filter((r) => r.color === "GREEN" || r.color === "YELLOW");
        if (days.length === 0) continue;
        const route = [idea.takeoffPlace, idea.intermediatePlaces, idea.arrivalPlace]
          .filter(Boolean)
          .join(" → ")
          .replaceAll(",", " → ");
        entries.push({ title: idea.title || "Volo", route: idea.returnMinutes > 0 ? `${route} e ritorno` : route, days });
        notified.push(idea.id);
      }

      // Previsioni incomplete: non si segna nulla e si riprova domani (la domenica si usa quel che c'è).
      if (failed && weekday !== 7) continue;
      if (evaluated.length === 0) continue;

      // La mail parte solo se almeno un volo ha un giorno verde.
      const send = entries.some((e) => e.days.some((d) => d.color === "GREEN"));
      if (send) {
        await sendUserEmail({ userId, ...buildFlightIdeaEmail(entries, todayKey) });
        console.log(`[flight-idea] Riepilogo settimanale inviato all'utente ${userId}`);
      }

      await prisma.dailyJobState.create({
        data: { key: jobKey, lastRunDateKey: todayKey, lastRunAt: now },
      });
      await prisma.flightIdea.updateMany({ where: { id: { in: evaluated } }, data: { lastEvaluatedAt: now } });
      if (send) {
        await prisma.flightIdea.updateMany({ where: { id: { in: notified } }, data: { lastNotifiedAt: now } });
      }
    } catch (error) {
      console.error(`[flight-idea] Errore nel riepilogo per l'utente ${userId}`, error);
    }
  }
}
