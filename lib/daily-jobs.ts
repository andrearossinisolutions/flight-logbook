import { MovementType, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sendUserEmail } from "@/lib/mail";
import {
  eur,
  formatDateDisplay,
  formatTimeDisplay,
  minutesToHoursMinutes,
  getRomeDateTimeParts,
  romeLocalDateTimeToUtcDate,
  hasTime,
} from "@/lib/utils";
import { buildMonthlyReportEmail } from "@/lib/monthly-report-email";
import { getMonthlyMaintenanceShares } from "@/lib/maintenance";
import { calculateHistoricalReports } from "@/lib/reports";
import { carbIcingRisk, type CarbIcingPeriod } from "@/lib/carb-icing";
import { evaluateHour, isPrecipitationCode, computeBestWindows, groupConditions, bestWindowsText, SEVERITY_COLORS, SEVERITY_EMOJI, SEVERITY_LABELS, sevKey, FIRST_HOUR, LAST_HOUR, type HourCondition, type BestWindows } from "@/lib/weather-windows";
import {
  fetchMetar,
  fetchTaf,
  getFltCatStyle,
  resolveQueryToIcaos,
  ITALIAN_AIRPORTS,
  getRelativeHumidity,
  getSpread,
  formatWind,
  formatVisibilityKm,
  decodeWeatherString,
  getCoordinatesFromName,
} from "@/lib/weather";




const ONE_MINUTE_MS = 60 * 1000;
const DAILY_RUN_HOUR = 9;
const ROME_TIME_ZONE = "Europe/Rome";
const DAILY_DIGEST_JOB_KEY = "daily-digest-email";

type DailyJobsSchedulerState = {
  started: boolean;
  intervalId: ReturnType<typeof setInterval> | null;
  lastRunDateKey: string | null;
};

type FlightMovement = Prisma.MovementGetPayload<{
  include: { flight: true };
}>;

type PaymentMovement = Prisma.MovementGetPayload<{
  select: {
    id: true;
    userId: true;
    type: true;
    date: true;
    amount: true;
    notes: true;
    isDraft: true;
  };
}>;

type ReminderMovement = Prisma.MovementGetPayload<{
  select: {
    id: true;
    userId: true;
    type: true;
    date: true;
    notes: true;
  };
}>;

type FlightForecast = {
  placeLabel: string;
  day: NonNullable<Awaited<ReturnType<typeof fetchWeekendWeather>>>[string];
};

declare global {
  var __dailyJobsSchedulerState: DailyJobsSchedulerState | undefined;
}

function getSchedulerState(): DailyJobsSchedulerState {
  if (!globalThis.__dailyJobsSchedulerState) {
    globalThis.__dailyJobsSchedulerState = {
      started: false,
      intervalId: null,
      lastRunDateKey: null,
    };
  }

  return globalThis.__dailyJobsSchedulerState;
}

function getRomeDateKey(date = new Date()) {
  const parts = getRomeDateTimeParts(date);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function getRomeDayRange(date = new Date(), dayOffset = 0) {
  const todayRome = getRomeDateTimeParts(date);
  const targetMarker = new Date(Date.UTC(todayRome.year, todayRome.month - 1, todayRome.day + dayOffset, 12, 0, 0));
  const targetStartParts = getRomeDateTimeParts(targetMarker);
  const nextDayMarker = new Date(Date.UTC(todayRome.year, todayRome.month - 1, todayRome.day + dayOffset + 1, 12, 0, 0));
  const nextStartParts = getRomeDateTimeParts(nextDayMarker);

  return {
    key: `${targetStartParts.year}-${String(targetStartParts.month).padStart(2, "0")}-${String(targetStartParts.day).padStart(2, "0")}`,
    start: romeLocalDateTimeToUtcDate(targetStartParts.year, targetStartParts.month, targetStartParts.day, 0, 0, 0),
    end: romeLocalDateTimeToUtcDate(nextStartParts.year, nextStartParts.month, nextStartParts.day, 0, 0, 0),
  };
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function flightType(flight: FlightMovement["flight"]) {
  if (!flight) {
    return "Volo";
  }
  const isPartnership = !!flight.partnershipAircraftId;

  if (flight.instructorMinutes === flight.durationMinutes) {
    return "Lezione";
  }

  if (flight.instructorMinutes > 0 && flight.instructorMinutes < flight.durationMinutes) {
    return isPartnership ? "Volo Società con lezione" : "Noleggio con lezione";
  }

  return isPartnership ? "Volo Società" : "Noleggio";
}

function paymentTypeLabel(item: PaymentMovement) {
  if (item.type === MovementType.SERVICE) {
    return "Pagamento servizio";
  }

  if (Number(item.amount) < 0) {
    return "Addebito / correzione saldo";
  }

  return "Ricarica credito";
}

export function buildDailyDigestEmail(args: {
  tomorrowFlights: FlightMovement[];
  duePayments: PaymentMovement[];
  todayReminders: ReminderMovement[];
  forecasts?: Map<string, FlightForecast>;
}) {
  const { tomorrowFlights, duePayments, todayReminders, forecasts } = args;
  const totalPaymentsAmount = duePayments.reduce((sum, item) => sum + Math.abs(Number(item.amount)), 0);

  const subjectParts = [];
  if (todayReminders.length > 0) {
    subjectParts.push(
      todayReminders.length === 1
        ? "1 promemoria oggi"
        : `${todayReminders.length} promemoria oggi`
    );
  }
  if (tomorrowFlights.length > 0) {
    subjectParts.push(
      tomorrowFlights.length === 1
        ? "1 volo pianificato domani"
        : `${tomorrowFlights.length} voli pianificati domani`,
    );
  }
  if (duePayments.length > 0) {
    subjectParts.push(
      duePayments.length === 1
        ? "1 pagamento in scadenza oggi"
        : `${duePayments.length} pagamenti in scadenza oggi`,
    );
  }

  const subject = `Flight Logbook · ${subjectParts.join(" · ")}`;

  const reminderText = todayReminders.length > 0
    ? [
        "Promemoria di oggi:",
        ...todayReminders.map((item, index) => {
          const isTimed = hasTime(item.date);
          const timeStr = isTimed ? ` alle ${formatTimeDisplay(item.date)}` : "";
          return `${index + 1}. Promemoria${timeStr}: ${item.notes}`;
        }),
      ].join("\n")
    : null;

  const flightText = tomorrowFlights.length > 0
    ? [
        "Voli pianificati per domani:",
        ...tomorrowFlights.map((item, index) => {
          const route = item.flight?.takeoffPlace || item.flight?.arrivalPlace
            ? ` · ${item.flight?.takeoffPlace ?? "?"} -> ${item.flight?.arrivalPlace ?? "?"}${item.flight?.isWorkshop ? " (volo officina)" : ""}`
            : "";

          const notes = item.notes ? `\n  Note: ${item.notes}` : "";

          const appUrl = process.env.APP_URL || "http://localhost:3000";
          const routeParam = [item.flight?.takeoffPlace, item.flight?.arrivalPlace].filter(Boolean).join(" - ") || item.notes || "";
          const briefingUrl = `${appUrl}/briefing?icao=${encodeURIComponent(routeParam)}&date=${encodeURIComponent(item.date.toISOString())}`;
          const forecast = forecasts?.get(item.id);
          const forecastText = forecast
            ? `\n  Previsioni ${forecast.placeLabel}: ${forecast.day.weatherEmoji} ${forecast.day.weatherText}, ` +
              `vento ${forecast.day.windSpeed} km/h (raff. ${forecast.day.windGusts}), ` +
              `VFR: ${forecast.day.vfrLabel}` +
              (forecast.day.vfrReasons !== "Nessuna criticità" ? ` (${forecast.day.vfrReasons})` : "") +
              (forecast.day.vfrVisibilityInfo ? `\n  ${forecast.day.vfrVisibilityInfo}` : "")
            : "";
          const briefingLinkText = `${forecastText}\n  Briefing Meteo: ${briefingUrl}`;

          return `${index + 1}. ${formatDateDisplay(item.date)} ${formatTimeDisplay(item.date)} · ${flightType(item.flight)} · ` +
            `${item.flight?.aircraftRegistration ?? "I-4150"} (${item.flight?.aircraftType ?? "P92"}) · ` +
            `${minutesToHoursMinutes(item.flight?.durationMinutes ?? 0)}${route}${notes}${briefingLinkText}`;
        }),
      ].join("\n")
    : null;

  const paymentText = duePayments.length > 0
    ? [
        "Pagamenti in scadenza oggi:",
        ...duePayments.map((item, index) => {
          const notes = item.notes ? `\n  Note: ${item.notes}` : "";

          return `${index + 1}. ${paymentTypeLabel(item)} · ${eur(Number(item.amount))}${notes}`;
        }),
      ].join("\n")
    : null;

  const text = [
    "Promemoria giornaliero Flight Logbook",
    reminderText,
    flightText,
    paymentText,
  ]
    .filter(Boolean)
    .join("\n\n");

  const summaryHtml = `
    <div style="margin: 0 0 24px; padding: 22px; border-radius: 24px; background: linear-gradient(135deg, #17324d 0%, #244a70 100%); color: #ffffff;">
      <div style="font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.78; margin-bottom: 10px;">
        Promemoria giornaliero
      </div>
      <div style="font-size: 30px; line-height: 1.1; font-weight: 800; margin-bottom: 10px;">
        Flight Logbook
      </div>
      <div style="font-size: 15px; line-height: 1.6; opacity: 0.92;">
        ${todayReminders.length > 0 ? `Hai <strong>${todayReminders.length}</strong> ${todayReminders.length === 1 ? "promemoria per oggi" : "promemoria per oggi"}` : ""}
        ${todayReminders.length > 0 && (tomorrowFlights.length > 0 || duePayments.length > 0) ? "<br />" : ""}
        ${tomorrowFlights.length > 0 ? `Hai <strong>${tomorrowFlights.length}</strong> ${tomorrowFlights.length === 1 ? "volo pianificato per domani" : "voli pianificati per domani"}` : "Nessun volo pianificato per domani"}
        ${(tomorrowFlights.length > 0 || todayReminders.length > 0) && duePayments.length > 0 ? "<br />" : ""}
        ${duePayments.length > 0 ? `Hai <strong>${duePayments.length}</strong> ${duePayments.length === 1 ? "pagamento in scadenza oggi" : "pagamenti in scadenza oggi"}` : ""}
      </div>
    </div>
  `;

  const remindersHtml = todayReminders.length > 0
    ? `
      <div style="margin: 0 0 28px;">
        <div style="font-size: 20px; font-weight: 800; color: #0284c7; margin: 0 0 14px;">Promemoria di oggi</div>
        ${todayReminders
          .map((item) => {
            const isTimed = hasTime(item.date);
            const timeStr = isTimed ? ` alle ${formatTimeDisplay(item.date)}` : "";

            return `
              <div style="margin: 0 0 14px; padding: 18px; border: 1px solid #bae6fd; border-radius: 20px; background: #f0f9ff;">
                <div style="display: flex; justify-content: space-between; gap: 12px; align-items: flex-start;">
                  <div>
                    <div style="font-size: 17px; font-weight: 800; color: #0369a1; margin-bottom: 6px;">
                      🔔 Promemoria${escapeHtml(timeStr)}
                    </div>
                    <div style="font-size: 14px; line-height: 1.5; color: #0f172a;">
                      ${escapeHtml(item.notes ?? "")}
                    </div>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `
    : "";

  const flightHtml = tomorrowFlights.length > 0
    ? `
      <div style="margin: 0 0 28px;">
        <div style="font-size: 20px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Voli pianificati per domani</div>
        ${tomorrowFlights
          .map((item) => {
            const route = item.flight?.takeoffPlace || item.flight?.arrivalPlace
              ? `
                <div style="margin-top: 10px; font-size: 14px; color: #17324d;">
                  <span style="font-weight: 700;">Tratta:</span>
                  🛫 ${escapeHtml(item.flight?.takeoffPlace ?? "?")} <span style="opacity: 0.6;"> · </span> 🛬 ${escapeHtml(item.flight?.arrivalPlace ?? "?")}${item.flight?.isWorkshop ? " <span style=\"opacity: 0.6;\"> · </span> Volo officina" : ""}
                </div>
              `
              : "";

            const notes = item.notes
              ? `
                <div style="margin-top: 10px; font-size: 14px; line-height: 1.5; color: #4c5f76;">
                  <span style="font-weight: 700; color: #17324d;">Note:</span> ${escapeHtml(item.notes)}
                </div>
              `
              : "";

            const appUrl = process.env.APP_URL || "http://localhost:3000";
            const routeParam = [item.flight?.takeoffPlace, item.flight?.arrivalPlace].filter(Boolean).join(" - ") || item.notes || "";
            const briefingUrl = `${appUrl}/briefing?icao=${encodeURIComponent(routeParam)}&date=${encodeURIComponent(item.date.toISOString())}`;

            const forecast = forecasts?.get(item.id);
            const forecastHtml = forecast
              ? `
                <div style="margin-top: 14px; padding: 12px 14px; border-radius: 12px; background: #f3f7fb; border: 1px solid #dbe5f0; font-size: 13px; color: #4c5f76; line-height: 1.5;">
                  <div style="font-weight: 800; color: #17324d; margin-bottom: 4px;">
                    ${forecast.day.weatherEmoji} Previsioni di domani · ${escapeHtml(forecast.placeLabel)}
                  </div>
                  ${escapeHtml(forecast.day.weatherText)} · ${forecast.day.tempMin}°C / ${forecast.day.tempMax}°C<br />
                  Vento ${forecast.day.windSpeed} km/h (raffiche ${forecast.day.windGusts} km/h) · Precipitazioni ${forecast.day.precipSum} mm (${forecast.day.precipProb}%)<br />
                  <strong>Volabilità:</strong> <span style="color: ${forecast.day.vfrColor}; font-weight: 800;">${forecast.day.vfrLabel}</span>
                  ${forecast.day.vfrVisibilityInfo ? `<br /><span style="font-size: 12px; color: #4c5f76;">${escapeHtml(forecast.day.vfrVisibilityInfo)}</span>` : ""}
                  ${
                    forecast.day.vfrReasons !== "Nessuna criticità"
                      ? `<br /><span style="font-size: 12px; color: #b45309; font-weight: bold;">⚠️ ${escapeHtml(forecast.day.vfrReasons)}</span>`
                      : ""
                  }
                  <div style="margin-top: 6px; font-size: 11px; color: #8b9bb0;">Previsione indicativa: il briefing METAR/TAF dettagliato arriverà poco prima del volo.</div>
                </div>
              `
              : "";

            return `
              <div style="margin: 0 0 14px; padding: 18px; border: 1px solid #dbe5f0; border-radius: 20px; background: #ffffff;">
                <div style="display: flex; justify-content: space-between; gap: 12px; align-items: flex-start;">
                  <div>
                    <div style="font-size: 17px; font-weight: 800; color: #17324d; margin-bottom: 6px;">
                      ${escapeHtml(flightType(item.flight))}
                    </div>
                    <div style="font-size: 14px; color: #4c5f76;">
                      ${escapeHtml(item.flight?.aircraftRegistration ?? "I-4150")} (${escapeHtml(item.flight?.aircraftType ?? "P92")})
                    </div>
                  </div>
                  <div style="text-align: right;">
                    <div style="font-size: 13px; color: #5b718c;">Durata prevista</div>
                    <div style="font-size: 18px; font-weight: 800; color: #17324d;">
                      ${escapeHtml(minutesToHoursMinutes(item.flight?.durationMinutes ?? 0))}
                    </div>
                  </div>
                </div>

                <div style="margin-top: 14px; font-size: 14px; color: #17324d;">
                  <span style="display: inline-block; margin-right: 14px;">📅 ${escapeHtml(formatDateDisplay(item.date))}</span>
                  <span style="display: inline-block;">🕒 ${escapeHtml(formatTimeDisplay(item.date))}</span>
                </div>

                ${route}
                ${notes}
                ${forecastHtml}

                <div style="margin-top: 16px;">
                  <a href="${briefingUrl}" style="display: inline-block; background-color: #16a34a; color: #ffffff; padding: 8px 16px; font-size: 13px; font-weight: 700; text-decoration: none; border-radius: 8px; border: 1px solid #15803d;">
                    🌤️ Briefing Meteo
                  </a>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `
    : "";

  const paymentsHtml = duePayments.length > 0
    ? `
      <div style="margin: 0;">
        <div style="font-size: 20px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Pagamenti in scadenza oggi</div>
        ${duePayments
          .map((item) => {
            const notes = item.notes
              ? `
                <div style="margin-top: 10px; font-size: 14px; line-height: 1.5; color: #6b5a4b;">
                  <span style="font-weight: 700; color: #7f3f1d;">Note:</span> ${escapeHtml(item.notes)}
                </div>
              `
              : "";

            return `
              <div style="margin: 0 0 14px; padding: 18px; border: 1px solid #f1d7c8; border-radius: 20px; background: #fffdfb;">
                <div style="display: flex; justify-content: space-between; gap: 12px; align-items: flex-start;">
                  <div>
                    <div style="font-size: 17px; font-weight: 800; color: #7f3f1d; margin-bottom: 6px;">
                      ${escapeHtml(paymentTypeLabel(item))}
                    </div>
                    <div style="font-size: 14px; color: #8b5c3d;">
                      📅 ${escapeHtml(formatDateDisplay(item.date))}
                    </div>
                  </div>
                  <div style="text-align: right;">
                    <div style="font-size: 13px; color: #8b5c3d;">Importo</div>
                    <div style="font-size: 18px; font-weight: 800; color: #7f3f1d;">
                      ${escapeHtml(eur(Number(item.amount)))}
                    </div>
                  </div>
                </div>

                ${notes}
              </div>
            `;
          })
          .join("")}
      </div>
    `
    : "";

  const html = `
    <div style="margin: 0; padding: 32px 16px; background: #edf3f8; font-family: Inter, 'Segoe UI', Arial, sans-serif; color: #17324d;">
      <div style="max-width: 760px; margin: 0 auto;">
        ${summaryHtml}

        <div style="background: #ffffff; border: 1px solid #dbe5f0; border-radius: 28px; padding: 24px;">
          <div style="font-size: 15px; line-height: 1.7; color: #4c5f76; margin-bottom: 24px;">
            Questo riepilogo è stato generato automaticamente da <strong style="color: #17324d;">Flight Logbook</strong>
            per aiutarti a tenere sotto controllo pianificazioni e scadenze della giornata.
          </div>

          ${remindersHtml}
          ${flightHtml}
          ${paymentsHtml}
        </div>
      </div>
    </div>
  `;

  return { subject, text, html };
}

function buildSingleReminderEmail(reminder: ReminderMovement) {
  const hasTime = reminder.date.getHours() !== 0 || reminder.date.getMinutes() !== 0;
  const timeStr = hasTime ? ` alle ${formatTimeDisplay(reminder.date)}` : "";
  const subject = `Flight Logbook · Promemoria${timeStr}`;

  const text = `Promemoria Flight Logbook\n\nPromemoria${timeStr}: ${reminder.notes}`;

  const html = `
    <div style="margin: 0; padding: 32px 16px; background: #edf3f8; font-family: Inter, 'Segoe UI', Arial, sans-serif; color: #17324d;">
      <div style="max-width: 600px; margin: 0 auto;">
        <div style="margin: 0 0 24px; padding: 22px; border-radius: 24px; background: linear-gradient(135deg, #17324d 0%, #244a70 100%); color: #ffffff;">
          <div style="font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.78; margin-bottom: 10px;">
            Notifica Promemoria
          </div>
          <div style="font-size: 30px; line-height: 1.1; font-weight: 800; margin-bottom: 10px;">
            Flight Logbook
          </div>
        </div>

        <div style="background: #ffffff; border: 1px solid #dbe5f0; border-radius: 28px; padding: 24px;">
          <div style="margin: 0 0 14px; padding: 18px; border: 1px solid #bae6fd; border-radius: 20px; background: #f0f9ff;">
            <div style="font-size: 17px; font-weight: 800; color: #0369a1; margin-bottom: 6px;">
              🔔 Promemoria${escapeHtml(timeStr)}
            </div>
            <div style="font-size: 15px; line-height: 1.6; color: #0f172a; white-space: pre-wrap;">
              ${escapeHtml(reminder.notes ?? "")}
            </div>
          </div>
          <div style="font-size: 13px; line-height: 1.7; color: #4c5f76; margin-top: 24px; text-align: center;">
            Questo promemoria è stato generato automaticamente da <strong>Flight Logbook</strong>.
          </div>
        </div>
      </div>
    </div>
  `;

  return { subject, text, html };
}

// Mini-briefing previsionale per i voli di domani: stessa logica/indice VFR del
// bollettino del weekend, calcolato sul luogo di partenza (fallback: base dell'utente).
async function getTomorrowFlightForecasts(
  flights: FlightMovement[],
  defaultBase: string | null | undefined,
  tomorrowKey: string,
) {
  const forecasts = new Map<string, FlightForecast>();
  const dayMarker = new Date(`${tomorrowKey}T12:00:00Z`);
  const dates = { friday: dayMarker, saturday: dayMarker, sunday: dayMarker };
  const cache = new Map<string, FlightForecast["day"] | null>();

  for (const item of flights) {
    const place = (item.flight?.takeoffPlace || defaultBase || "").trim();
    if (!place) continue;

    try {
      const icao = place.toUpperCase();
      const known = ITALIAN_AIRPORTS[icao];
      const coords = known ?? (await getCoordinatesFromName(place));
      if (!coords) continue;

      const cacheKey = `${coords.lat},${coords.lon}`;
      if (!cache.has(cacheKey)) {
        const weather = await fetchWeekendWeather(coords.lat, coords.lon, dates);
        cache.set(cacheKey, weather?.friday ?? null);
      }
      const day = cache.get(cacheKey);
      if (day) forecasts.set(item.id, { placeLabel: known ? icao : place, day });
    } catch (error) {
      console.error(`[daily-jobs] Errore nel recupero previsioni per il volo ${item.id}`, error);
    }
  }

  return forecasts;
}

async function runDailyJobs(now = new Date()) {
  console.log(`[daily-jobs] Avvio controlli giornalieri per ${getRomeDateKey(now)}`);
  await runDailyChecksAndActions(now);
}

export async function checkAndSendTimedReminders(now = new Date()) {
  // Finestra temporale di 2 ore nel passato per intercettare promemoria dovuti
  const windowStart = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  const windowEnd = now;

  const reminders = await prisma.movement.findMany({
    where: {
      type: MovementType.REMINDER,
      date: {
        gte: windowStart,
        lte: windowEnd,
      },
    },
    select: {
      id: true,
      userId: true,
      type: true,
      date: true,
      notes: true,
    },
  });

  for (const reminder of reminders) {
    const isTimed = hasTime(reminder.date);
    if (!isTimed) {
      continue;
    }

    const jobKey = `reminder-sent-${reminder.id}-${reminder.date.getTime()}`;

    const alreadySent = await prisma.dailyJobState.findUnique({
      where: { key: jobKey },
    });

    if (alreadySent) {
      continue;
    }

    const email = buildSingleReminderEmail(reminder);

    try {
      await sendUserEmail({
        userId: reminder.userId,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });

      console.log(`[daily-jobs] Email promemoria inviata a ${reminder.userId} per il promemoria ${reminder.id}`);

      await prisma.dailyJobState.create({
        data: {
          key: jobKey,
          lastRunDateKey: getRomeDateKey(now),
          lastRunAt: now,
        },
      });
    } catch (error) {
      console.error(`[daily-jobs] Errore invio email promemoria per utente ${reminder.userId}`, error);
    }
  }
}

async function getPersistedLastRunDateKey() {
  const jobState = await prisma.dailyJobState.findUnique({
    where: { key: DAILY_DIGEST_JOB_KEY },
    select: { lastRunDateKey: true },
  });

  return jobState?.lastRunDateKey ?? null;
}

async function savePersistedLastRun(now: Date, dateKey: string) {
  await prisma.dailyJobState.upsert({
    where: { key: DAILY_DIGEST_JOB_KEY },
    update: {
      lastRunDateKey: dateKey,
      lastRunAt: now,
    },
    create: {
      key: DAILY_DIGEST_JOB_KEY,
      lastRunDateKey: dateKey,
      lastRunAt: now,
    },
  });
}

export async function runDailyChecksAndActions(now = new Date()) {
  await runMonthlyReports(now);

  try {
    await sendWeekendWeatherDigest(now);
  } catch (error) {
    console.error("[daily-jobs] Errore durante l'invio del meteo del weekend", error);
  }

  try {
    await checkAndSendNoBaseReminders(now);
  } catch (error) {
    console.error("[daily-jobs] Errore durante l'invio dei promemoria base mancante", error);
  }

  const todayRange = getRomeDayRange(now, 0);
  const tomorrowRange = getRomeDayRange(now, 1);

  const [tomorrowFlights, duePayments, todayReminders] = await Promise.all([
    prisma.movement.findMany({
      where: {
        type: MovementType.FLIGHT,
        isDraft: true,
        date: {
          gte: tomorrowRange.start,
          lt: tomorrowRange.end,
        },
      },
      include: { flight: true },
      orderBy: [{ userId: "asc" }, { date: "asc" }, { createdAt: "asc" }],
    }),
    prisma.movement.findMany({
      where: {
        type: { in: [MovementType.TOPUP, MovementType.SERVICE] },
        isDraft: true,
        date: {
          gte: todayRange.start,
          lt: todayRange.end,
        },
      },
      select: {
        id: true,
        userId: true,
        type: true,
        date: true,
        amount: true,
        notes: true,
        isDraft: true,
      },
      orderBy: [{ userId: "asc" }, { date: "asc" }, { createdAt: "asc" }],
    }),
    prisma.movement.findMany({
      where: {
        type: MovementType.REMINDER,
        date: {
          gte: todayRange.start,
          lt: todayRange.end,
        },
      },
      select: {
        id: true,
        userId: true,
        type: true,
        date: true,
        notes: true,
      },
      orderBy: [{ userId: "asc" }, { date: "asc" }, { createdAt: "asc" }],
    }),
  ]);

  // Filtriamo i promemoria di oggi escludendo quelli con un orario impostato.
  // Quelli con un orario impostato verranno inviati all'orario specifico.
  const remindersWithoutTime = todayReminders.filter((item) => {
    return !hasTime(item.date);
  });

  const userIds = new Set([
    ...tomorrowFlights.map((item) => item.userId),
    ...duePayments.map((item) => item.userId),
    ...remindersWithoutTime.map((item) => item.userId),
  ]);

  if (userIds.size === 0) {
    console.log("[daily-jobs] Nessun volo domani, pagamento oggi o promemoria oggi da notificare");
    return;
  }

  for (const userId of userIds) {
    const userTomorrowFlights = tomorrowFlights.filter((item) => item.userId === userId);
    const userDuePayments = duePayments.filter((item) => item.userId === userId);
    const userTodayReminders = remindersWithoutTime.filter((item) => item.userId === userId);

    if (
      userTomorrowFlights.length === 0 &&
      userDuePayments.length === 0 &&
      userTodayReminders.length === 0
    ) {
      continue;
    }

    let forecasts: Map<string, FlightForecast> | undefined;
    if (userTomorrowFlights.length > 0) {
      const settings = await prisma.settings.findUnique({ where: { userId } }).catch(() => null);
      forecasts = await getTomorrowFlightForecasts(userTomorrowFlights, settings?.defaultBase, tomorrowRange.key);
    }

    const email = buildDailyDigestEmail({
      tomorrowFlights: userTomorrowFlights,
      duePayments: userDuePayments,
      todayReminders: userTodayReminders,
      forecasts,
    });

    try {
      await sendUserEmail({
        userId,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });

      console.log(
        `[daily-jobs] Email inviata a ${userId}: ${userTomorrowFlights.length} voli domani, ${userDuePayments.length} pagamenti oggi, ${userTodayReminders.length} promemoria oggi`,
      );
    } catch (error) {
      console.error(`[daily-jobs] Errore invio email per utente ${userId}`, error);
    }
  }
}

async function runMonthlyReports(now: Date) {
  const parts = getRomeDateTimeParts(now);
  if (parts.day !== 1) return;

  const targetMonth = parts.month === 1 ? 12 : parts.month - 1;
  const targetYear = parts.month === 1 ? parts.year - 1 : parts.year;
  
  const jobKey = `monthly-report-${targetYear}-${targetMonth}`;
  
  const jobState = await prisma.dailyJobState.findUnique({
    where: { key: jobKey }
  });
  if (jobState) return;

  const partnerships = await prisma.partnership.findMany({
    include: {
      members: { include: { user: true } },
      aircrafts: true,
    }
  });

  const startOfMonth = new Date(targetYear, targetMonth - 1, 1);

  for (const partnership of partnerships) {
    if (partnership.members.length === 0) continue;

    try {
      const reportData = await calculateHistoricalReports(partnership.id, targetYear, targetMonth - 1);

      // Check for Hobbs mismatches for this partnership's flights
      let hasHobbsMismatches = false;
      const partnershipFlights = await prisma.flight.findMany({
        where: {
          partnershipAircraft: {
            partnershipId: partnership.id,
          },
          movement: {
            isDraft: false,
          },
        },
        include: {
          movement: true,
        },
      });

      const flightHoursMap = new Map<string, { startHours: number; endHours: number }>();
      for (const a of (partnership.aircrafts || [])) {
        const aircraftFlights = partnershipFlights
          .filter((f: any) => f.partnershipAircraftId === a.id)
          .map((f: any) => ({
            ...f,
            dateVal: new Date(f.movement.date).getTime()
          }))
          .sort((x: any, y: any) => x.dateVal - y.dateVal);

        let currentHours = Number(a.initialHours);
        for (const f of aircraftFlights) {
          const durationHours = f.durationMinutes / 60;
          const startHours = currentHours;
          const endHours = currentHours + durationHours;
          currentHours = endHours;
          flightHoursMap.set(f.id, { startHours, endHours });
        }

        const formatHoursToHHMM = (hours: number) => {
          const totalMinutes = Math.round(hours * 60);
          const h = Math.floor(totalMinutes / 60);
          const m = totalMinutes % 60;
          return `${h}:${m < 10 ? '0' : ''}${m}`;
        };

        const getFlightOrametro = (flight: any) => {
          if (flight.hobbsStartMinutes != null && flight.hobbsEndMinutes != null) {
            return {
              start: flight.hobbsStartMinutes / 60,
              end: flight.hobbsEndMinutes / 60
            };
          }
          return {
            start: null,
            end: null
          };
        };

        for (const flight of aircraftFlights) {
          if (flight.hobbsStartMinutes == null || flight.hobbsEndMinutes == null) {
            hasHobbsMismatches = true;
            break;
          }
        }
        if (hasHobbsMismatches) break;

        for (let i = 0; i < aircraftFlights.length - 1; i++) {
          const currentFlight = aircraftFlights[i];
          const nextFlight = aircraftFlights[i + 1];

          const currentOram = getFlightOrametro(currentFlight);
          const nextOram = getFlightOrametro(nextFlight);

          if (currentOram && nextOram) {
            if (currentOram.end !== null && nextOram.start !== null) {
              const currentEndStr = formatHoursToHHMM(currentOram.end);
              const nextStartStr = formatHoursToHHMM(nextOram.start);

              if (currentEndStr !== nextStartStr) {
                hasHobbsMismatches = true;
                break;
              }
            }
          }
        }
        if (hasHobbsMismatches) break;
      }

      for (const member of partnership.members) {
        const userReport = reportData.reports.find(r => r.userId === member.userId);
        if (!userReport) continue;

        const isMemberAdmin = member.role === "ADMIN";

        const email = buildMonthlyReportEmail({
          monthName: startOfMonth.toLocaleString('it-IT', { month: 'long', year: 'numeric' }),
          partnershipName: partnership.name,
          fixedCostPerMember: userReport.fixedCost,
          fixedCostTotal: reportData.fixedCostTotal,
          flightCost: userReport.flightCost,
          totalCost: userReport.totalCost,
          localBalance: userReport.localBalance,
          previousDebt: userReport.previousDebt,
          totalBalance: userReport.totalBalance,
          durationMinutes: userReport.durationMinutes,
          aircraftDetails: userReport.aircraftDetails,
          memberCount: partnership.members.length,
          advancedExpense: userReport.advancedExpense,
          disableSharedFund: partnership.disableSharedFund,
          maintenanceShare: userReport.maintenanceShare,
          hoursExpenseShare: userReport.hoursExpenseShare,
          isAdmin: isMemberAdmin,
          hasOrametriMismatch: hasHobbsMismatches,
        });

        try {
          await sendUserEmail({
            userId: member.userId,
            subject: email.subject,
            text: email.text,
            html: email.html,
          });
          console.log(`[daily-jobs] Inviato report mensile a ${member.userId} per società ${partnership.name}`);
        } catch(e) {
          console.error(`[daily-jobs] Errore invio report mensile a ${member.userId}`, e);
        }
      }
    } catch(err) {
      console.error(`[daily-jobs] Errore calcolo report mensile per società ${partnership.id}`, err);
    }
  }

  await prisma.dailyJobState.create({
    data: {
      key: jobKey,
      lastRunDateKey: getRomeDateKey(now),
      lastRunAt: now,
    }
  });
}

export function buildPreFlightWeatherEmail(args: {
  flight: FlightMovement;
  stationsWeather: {
    icao: string;
    name: string;
    metar: any;
    taf: any;
  }[];
}) {
  const { flight, stationsWeather } = args;

  const takeoff = flight.flight?.takeoffPlace || "?";
  const arrival = flight.flight?.arrivalPlace || "?";
  const routeStr = `${takeoff} ➔ ${arrival}`;
  const subject = `Flight Logbook · Briefing Meteo Pre-Volo (${routeStr})`;

  const flightTimeStr = flight.date.toLocaleString("it-IT", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Rome"
  }) + " LT";

  const appUrl = process.env.APP_URL || "http://localhost:3000";
  const routeParam = [flight.flight?.takeoffPlace, flight.flight?.arrivalPlace].filter(Boolean).join(" - ") || flight.notes || "";
  const briefingUrl = `${appUrl}/briefing?icao=${encodeURIComponent(routeParam)}&date=${encodeURIComponent(flight.date.toISOString())}`;

  function formatTafTime(seconds: number) {
    const d = new Date(seconds * 1000);
    return d.toLocaleString("it-IT", {
      weekday: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Rome"
    });
  }

  function formatChangeIndicator(change: string | null | undefined, prob: number | null | undefined) {
    const base = change?.toUpperCase();
    if (!base) return "Condizioni iniziali";
    
    let label = base;
    if (base === "BECMG") label = "In evoluzione (BECMG)";
    else if (base === "TEMPO") label = "Temporaneamente (TEMPO)";
    else if (base === "FM") label = "Da ora in poi (FM)";
    else if (base.startsWith("PROB")) label = `Probabilità ${prob || base.replace("PROB", "")}%`;
    
    if (prob && !base.startsWith("PROB")) {
      label = `Probabilità ${prob}% (${base})`;
    }
    
    return label;
  }

  const textParts = [
    `Briefing Meteo Pre-Volo - Flight Logbook`,
    `Volo: ${flightType(flight.flight)} su ${flight.flight?.aircraftRegistration ?? "I-4150"} (${flight.flight?.aircraftType ?? "P92"})`,
    `Tratta: ${routeStr}`,
    `Orario di partenza: ${flightTimeStr}`,
    `Link Briefing Completo: ${briefingUrl}`,
    `\n--- BOLLETTINI METEO ---`
  ];

  for (const sw of stationsWeather) {
    textParts.push(`\nStazione: ${sw.icao} - ${sw.name}`);
    if (sw.metar) {
      textParts.push(`  METAR Categoria: ${sw.metar.fltCat}`);
      textParts.push(`  Raw METAR: ${sw.metar.rawOb}`);
      textParts.push(`  Temp: ${sw.metar.temp}°C / Dewpoint: ${sw.metar.dewp}°C`);
      const carbIcingText = carbIcingRisk(sw.metar.temp, sw.metar.dewp);
      textParts.push(
        carbIcingText
          ? `  Ghiaccio carburatore: ${carbIcingText.label} (Crociera: ${carbIcingText.cruise}, Discesa: ${carbIcingText.descent})`
          : `  Ghiaccio carburatore: N/D`
      );
      textParts.push(`  Vento: ${sw.metar.wdir}° @ ${sw.metar.wspd} kt`);
    } else {
      textParts.push(`  Nessun dato METAR attuale.`);
    }

    if (sw.taf) {
      textParts.push(`  Raw TAF: ${sw.taf.rawTAF}`);
      for (const fcst of sw.taf.fcsts || []) {
        const changeLabel = formatChangeIndicator(fcst.fcstChange, fcst.probability);
        const wStr = fcst.wdir !== null && fcst.wspd !== null ? formatWind(fcst.wdir, fcst.wspd, fcst.wgst) : "Nessuna variazione";
        const vStr = fcst.visib !== null && fcst.visib !== undefined ? `${formatVisibilityKm(fcst.visib).primary}` : "Nessuna variazione";
        textParts.push(`    Periodo: ${changeLabel} (${formatTafTime(fcst.timeFrom)} - ${formatTafTime(fcst.timeTo)})`);
        textParts.push(`      Vento: ${wStr} | Visibilità: ${vStr}`);
        if (fcst.wxString) {
          textParts.push(`      Meteo: ${decodeWeatherString(fcst.wxString)}`);
        }
      }
    } else {
      textParts.push(`  Nessun bollettino TAF attuale.`);
    }
  }

  const text = textParts.join("\n");

  const stationsSummaryHtml = stationsWeather
    .map((sw) => {
      const fltCatStyle = sw.metar ? getFltCatStyle(sw.metar.fltCat) : null;
      const catLabel = fltCatStyle ? fltCatStyle.label : "DATO N/D";
      const catColor = fltCatStyle ? fltCatStyle.color : "#64748b";
      const catBg = fltCatStyle ? fltCatStyle.bg : "#f1f5f9";
      const catBorder = fltCatStyle ? fltCatStyle.border : "1px solid #e2e8f0";

      return `
        <div style="display: inline-flex; align-items: center; gap: 8px; margin-right: 16px; margin-bottom: 8px; padding: 6px 12px; border-radius: 8px; background-color: ${catBg}; border: ${catBorder}; color: ${catColor}; font-weight: 700; font-size: 13px;">
          <span>${sw.icao}</span>
          <span style="font-size: 11px; opacity: 0.85;">(${catLabel})</span>
        </div>
      `;
    })
    .join("");

  const stationsDetailsHtml = stationsWeather
    .map((sw) => {
      const fltCatStyle = sw.metar ? getFltCatStyle(sw.metar.fltCat) : null;
      const catBadge = fltCatStyle 
        ? `<span style="display: inline-block; padding: 3px 8px; font-size: 11px; font-weight: 700; border-radius: 6px; background-color: ${fltCatStyle.bg}; border: ${fltCatStyle.border}; color: ${fltCatStyle.color};">${fltCatStyle.label}</span>`
        : "";

      let metarHtml = "";
      if (sw.metar) {
        const humidity = getRelativeHumidity(sw.metar.temp, sw.metar.dewp);
        const spread = getSpread(sw.metar.temp, sw.metar.dewp);
        const carbIcing = carbIcingRisk(sw.metar.temp, sw.metar.dewp);
        const carbIcingHtml = carbIcing
          ? `<span style="display: inline-block; padding: 2px 8px; font-size: 11px; font-weight: 700; border-radius: 6px; background-color: ${carbIcing.bg}; border: ${carbIcing.border}; color: ${carbIcing.color};">${carbIcing.label}</span><br />Crociera: ${carbIcing.cruise}<br />Discesa: ${carbIcing.descent}`
          : "N/D";
        metarHtml = `
          <div style="margin-top: 8px; padding: 12px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px;">
            <div style="font-size: 13px; font-weight: 700; color: #475569; margin-bottom: 4px;">Condizioni Attuali (METAR) ${catBadge}</div>
            <div style="font-family: monospace; font-size: 12px; background: #0f172a; color: #38bdf8; padding: 8px; border-radius: 6px; margin-bottom: 8px; overflow-x: auto; white-space: pre-wrap; word-break: break-all;">
              ${sw.metar.rawOb}
            </div>
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; font-size: 13px;">
              <div><strong>Temperatura:</strong> ${sw.metar.temp}°C</div>
              <div><strong>Dewpoint:</strong> ${sw.metar.dewp}°C (Spread: ${spread}°C)</div>
              <div><strong>Umidità Relativa:</strong> ${humidity}%</div>
              <div style="grid-column: 1 / -1;"><strong>Ghiaccio carburatore:</strong> ${carbIcingHtml}</div>
              <div><strong>Vento:</strong> ${sw.metar.wdir}° a ${sw.metar.wspd} kt</div>
            </div>
          </div>
        `;
      } else {
        metarHtml = `
          <div style="margin-top: 8px; padding: 12px; background-color: #fef2f2; border: 1px solid #fee2e2; border-radius: 8px; color: #991b1b; font-size: 13px;">
            ⚠️ Nessun dato METAR disponibile al momento per questa stazione.
          </div>
        `;
      }

      let tafHtml = "";
      if (sw.taf) {
        const fcstsHtml = (sw.taf.fcsts || [])
          .map((fcst: any) => {
            const hasClouds = fcst.clouds && fcst.clouds.length > 0;
            const changeLabel = formatChangeIndicator(fcst.fcstChange, fcst.probability);
            
            let itemBg = "#ffffff";
            let itemBorder = "1px solid #e2e8f0";
            let itemHeaderColor = "#1e293b";
            
            if (fcst.fcstChange === "TEMPO") {
              itemBg = "rgba(245, 158, 11, 0.02)";
              itemBorder = "1px solid rgba(245, 158, 11, 0.15)";
              itemHeaderColor = "#b45309";
            } else if (fcst.fcstChange === "BECMG") {
              itemBg = "rgba(37, 99, 235, 0.02)";
              itemBorder = "1px solid rgba(37, 99, 235, 0.15)";
              itemHeaderColor = "#1d4ed8";
            } else if (!fcst.fcstChange) {
              itemBg = "rgba(31, 111, 91, 0.02)";
              itemBorder = "1px solid rgba(31, 111, 91, 0.15)";
              itemHeaderColor = "#1f6f5b";
            }

            const weatherBadge = fcst.wxString 
              ? `<span style="display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 700; border-radius: 4px; background-color: #fee2e2; color: #b91c1c; margin-left: 8px;">⚠️ ${decodeWeatherString(fcst.wxString)}</span>`
              : "";

            const windStr = fcst.wdir !== null && fcst.wspd !== null
              ? formatWind(fcst.wdir, fcst.wspd, fcst.wgst)
              : '<span style="color: #94a3b8;">Nessuna variazione</span>';

            const visStr = fcst.visib !== null && fcst.visib !== undefined
              ? `${formatVisibilityKm(fcst.visib).primary} (${formatVisibilityKm(fcst.visib).secondary})`
              : '<span style="color: #94a3b8;">Nessuna variazione</span>';

            const cloudsStr = hasClouds
              ? fcst.clouds.map((cloud: any) => `${cloud.cover} ${cloud.base !== null ? `a ${cloud.base} ft` : ""}${cloud.type ? ` (${cloud.type})` : ""}`).join("<br />")
              : '<span style="color: #94a3b8;">Nessuna variazione</span>';

            return `
              <div style="margin-top: 10px; padding: 12px; border: ${itemBorder}; background-color: ${itemBg}; border-radius: 8px; font-size: 13px;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; flex-wrap: wrap; gap: 4px;">
                  <strong style="color: ${itemHeaderColor}; text-transform: uppercase; font-size: 11px; letter-spacing: 0.03em;">${changeLabel}</strong>
                  <span style="font-size: 12px; font-weight: 700; color: #475569;">⏱️ ${formatTafTime(fcst.timeFrom)} - ${formatTafTime(fcst.timeTo)}</span>
                </div>
                <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; font-size: 12px; border-top: 1px solid #f1f5f9; padding-top: 8px; margin-top: 4px;">
                  <div><strong>Vento:</strong><br />${windStr}</div>
                  <div><strong>Visibilità:</strong><br />${visStr} ${weatherBadge}</div>
                  <div><strong>Nubi:</strong><br />${cloudsStr}</div>
                </div>
              </div>
            `;
          })
          .join("");

        tafHtml = `
          <div style="margin-top: 8px; padding: 12px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px;">
            <div style="font-size: 13px; font-weight: 700; color: #475569; margin-bottom: 4px;">Previsioni Terminali (TAF)</div>
            <div style="font-family: monospace; font-size: 12px; background: #0f172a; color: #34d399; padding: 8px; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; word-break: break-all;">
              ${sw.taf.rawTAF}
            </div>
            <div style="margin-top: 8px;">
              ${fcstsHtml}
            </div>
          </div>
        `;
      } else {
        tafHtml = `
          <div style="margin-top: 8px; padding: 12px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; color: #64748b; font-size: 13px;">
            Nessun bollettino TAF disponibile per questa stazione.
          </div>
        `;
      }

      return `
        <div style="margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px dashed #e2e8f0;">
          <div style="font-size: 16px; font-weight: 800; color: #17324d; margin-bottom: 6px;">
            ✈️ ${sw.icao} - ${sw.name}
          </div>
          ${metarHtml}
          ${tafHtml}
        </div>
      `;
    })
    .join("");

  const html = `
    <div style="margin: 0; padding: 24px 16px; background-color: #edf3f8; font-family: Inter, 'Segoe UI', Arial, sans-serif; color: #17324d;">
      <div style="max-width: 680px; margin: 0 auto;">
        
        <!-- Header Volo -->
        <div style="margin: 0 0 20px; padding: 20px; border-radius: 20px; background: linear-gradient(135deg, #17324d 0%, #244a70 100%); color: #ffffff;">
          <div style="font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.8; margin-bottom: 4px;">
            Briefing Meteo Pre-Volo (1 Ora alla Partenza)
          </div>
          <div style="font-size: 24px; font-weight: 800; margin-bottom: 8px;">
            ${routeStr}
          </div>
          <div style="font-size: 14px; opacity: 0.9;">
            Decollo previsto: <strong>${flightTimeStr}</strong>
          </div>
          <div style="font-size: 14px; opacity: 0.9; margin-top: 4px;">
            Aeromobile: <strong>${flight.flight?.aircraftRegistration ?? "I-4150"} (${flight.flight?.aircraftType ?? "P92"})</strong>
          </div>
        </div>

        <!-- Card Principale Dettagli -->
        <div style="background: #ffffff; border: 1px solid #dbe5f0; border-radius: 20px; padding: 20px; box-shadow: 0 6px 15px rgba(20, 32, 51, 0.03);">
          
          <div style="font-size: 14px; color: #4c5f76; margin-bottom: 16px; line-height: 1.5;">
            Di seguito trovi i bollettini METAR e TAF più recenti per la tratta del tuo volo odierno.
          </div>

          <!-- Categorie di Volo delle Stazioni -->
          <div style="margin-bottom: 20px;">
            ${stationsSummaryHtml}
          </div>

          <!-- Dettagli per Singola Stazione -->
          <div>
            ${stationsDetailsHtml}
          </div>

          <!-- Call To Action Briefing Completo -->
          <div style="margin-top: 24px; text-align: center;">
            <a href="${briefingUrl}" style="display: inline-block; background-color: #16a34a; color: #ffffff; padding: 12px 24px; font-size: 15px; font-weight: 700; text-decoration: none; border-radius: 10px; border: 1px solid #15803d; box-shadow: 0 4px 10px rgba(22, 163, 74, 0.15);">
              🌤️ Apri Briefing Completo
            </a>
            <div style="font-size: 12px; color: #64748b; margin-top: 8px;">
              Accedi alla mappa interattiva Ventusky e alle carte aeronautiche SWLL complete.
            </div>
          </div>

        </div>

      </div>
    </div>
  `;

  return { subject, text, html };
}

export async function checkAndSendPreFlightWeatherEmails(now = new Date()) {
  const windowStart = now;
  const windowEnd = new Date(now.getTime() + 75 * 60 * 1000);

  const flights = await prisma.movement.findMany({
    where: {
      type: MovementType.FLIGHT,
      isDraft: true,
      date: {
        gte: windowStart,
        lte: windowEnd,
      },
    },
    include: {
      flight: true,
    },
  });

  for (const flight of flights) {
    const jobKey = `preflight-weather-sent-${flight.id}`;

    const alreadySent = await prisma.dailyJobState.findUnique({
      where: { key: jobKey },
    });

    if (alreadySent) {
      continue;
    }

    const user = await prisma.user.findUnique({
      where: { id: flight.userId },
      include: { settings: true },
    });

    if (!user) {
      continue;
    }

    const defaultBase = user.settings?.defaultBase || "LIML";
    const routeQuery = [flight.flight?.takeoffPlace, flight.flight?.arrivalPlace]
      .filter(Boolean)
      .join(" - ") || flight.notes || "";

    if (!routeQuery) {
      continue;
    }

    const icaos = await resolveQueryToIcaos(routeQuery, defaultBase);
    if (icaos.length === 0) {
      continue;
    }

    const stationsWeather = await Promise.all(
      icaos.map(async (icaoCode) => {
        const apt = ITALIAN_AIRPORTS[icaoCode];
        const [metar, taf] = await Promise.all([
          fetchMetar(icaoCode),
          fetchTaf(icaoCode),
        ]);
        return {
          icao: icaoCode,
          name: apt?.name || metar?.name || taf?.name || "Aeroporto",
          metar,
          taf,
        };
      })
    );

    const email = buildPreFlightWeatherEmail({
      flight,
      stationsWeather,
    });

    try {
      await sendUserEmail({
        userId: flight.userId,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });

      console.log(
        `[daily-jobs] Email meteo pre-volo inviata con successo a ${user.email} per il volo ${flight.id}`
      );

      await prisma.dailyJobState.create({
        data: {
          key: jobKey,
          lastRunDateKey: getRomeDateKey(now),
          lastRunAt: now,
        },
      });
    } catch (error) {
      console.error(
        `[daily-jobs] Errore nell'invio dell'email meteo pre-volo per il volo ${flight.id}`,
        error
      );
    }
  }
}

// --- SERVIZIO NEWSLETTER METEO WEEKEND (VEN-DOM) ---

function getDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Raggio della Terra in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function getAirportsWithinRadiusOfCoords(baseLat: number, baseLon: number, radiusKm = 100, excludeIcao?: string) {
  const list = [];
  for (const [icao, apt] of Object.entries(ITALIAN_AIRPORTS)) {
    if (excludeIcao && icao.toUpperCase() === excludeIcao.toUpperCase()) {
      continue;
    }
    const dist = getDistanceKm(baseLat, baseLon, apt.lat, apt.lon);
    if (dist <= radiusKm) {
      list.push({
        icao,
        name: apt.name,
        lat: apt.lat,
        lon: apt.lon,
        distanceKm: Math.round(dist),
      });
    }
  }
  list.sort((a, b) => a.distanceKm - b.distanceKm);
  return list;
}

export function getAirportsWithinRadius(baseIcao: string, radiusKm = 100) {
  const baseApt = ITALIAN_AIRPORTS[baseIcao.toUpperCase()];
  if (!baseApt) return [];

  return getAirportsWithinRadiusOfCoords(baseApt.lat, baseApt.lon, radiusKm, baseIcao);
}

export function getWeekendDates(referenceDate: Date) {
  const day = referenceDate.getDay(); // 0 = Dom, 1 = Lun, ..., 6 = Sab
  const dayOfWeek = day === 0 ? 7 : day;

  const friday = new Date(referenceDate);
  friday.setDate(referenceDate.getDate() + (5 - dayOfWeek));

  const saturday = new Date(friday);
  saturday.setDate(friday.getDate() + 1);

  const sunday = new Date(friday);
  sunday.setDate(friday.getDate() + 2);

  return { friday, saturday, sunday };
}

function weatherCodeToText(code: number): { text: string; emoji: string } {
  if (code === 0) return { text: "Sereno", emoji: "☀️" };
  if (code === 1 || code === 2) return { text: "Poco nuvoloso", emoji: "🌤️" };
  if (code === 3) return { text: "Coperto", emoji: "☁️" };
  if (code === 45 || code === 48) return { text: "Nebbia", emoji: "🌫️" };
  if (code >= 51 && code <= 57) return { text: "Pioggerella", emoji: "🌧️" };
  if (code >= 61 && code <= 67) return { text: "Pioggia", emoji: "🌧️" };
  if (code >= 71 && code <= 77) return { text: "Neve", emoji: "❄️" };
  if (code >= 80 && code <= 82) return { text: "Rovesci di pioggia", emoji: "🌧️" };
  if (code >= 85 && code <= 86) return { text: "Rovesci di neve", emoji: "❄️" };
  if (code >= 95 && code <= 99) return { text: "Temporale", emoji: "⛈️" };
  return { text: "Variabile", emoji: "⛅" };
}

function visibilityCategory(visibilityM: number): string {
  if (visibilityM < 2500) return "Sconsigliato";
  if (visibilityM <= 5000) return "Marginale";
  if (visibilityM <= 10000) return "Buona";
  return "Ottima";
}

function isPrecipitationWeatherCode(code: number): boolean {
  return isPrecipitationCode(code);
}

function calculateVfrIndex(params: {
  windSpeedMaxKm: number;
  windGustsMaxKm: number;
  precipSumMm: number;
  precipProbMax: number;
  weatherCode: number;
  visibilityMinM?: number | null;
  daytimeVisibility?: Array<{ time: string; visibility: number }>;
}) {
  const { windSpeedMaxKm, windGustsMaxKm, precipSumMm, precipProbMax, weatherCode, visibilityMinM, daytimeVisibility = [] } = params;
  const windSpeedKt = windSpeedMaxKm / 1.852;
  const windGustsKt = windGustsMaxKm / 1.852;

  let score = 100;
  let reasons: string[] = [];
  let visibilityInfo: string | null = null;
  let visibilityNotFlyable = false;
  let partialLowVisibility = false;
  let rainNotFlyable = false;

  // Per aerei leggeri e ultraleggeri la pioggia non è accettabile: con pioggia
  // probabile il volo è sconsigliato, con rischio pioggia al massimo marginale.
  const isRainCode =
    (weatherCode >= 51 && weatherCode <= 67) ||
    (weatherCode >= 71 && weatherCode <= 77) ||
    (weatherCode >= 80 && weatherCode <= 86) ||
    weatherCode >= 95;
  let maxScore = 100;

  if (weatherCode >= 95 || precipSumMm > 5) {
    score -= 60;
    maxScore = Math.min(maxScore, 30);
    reasons.push("Pioggia abbondante / temporali");
    rainNotFlyable = true;
  } else if (isRainCode || precipSumMm > 1 || precipProbMax >= 70) {
    score -= 50;
    maxScore = Math.min(maxScore, 30);
    reasons.push("Pioggia");
    rainNotFlyable = isRainCode || precipSumMm > 0.1;
  } else if (precipSumMm > 0.1 || precipProbMax > 40) {
    score -= 30;
    maxScore = Math.min(maxScore, 65);
    reasons.push("Rischio pioggia");
    rainNotFlyable = precipSumMm > 0.1;
  } else if (precipProbMax > 20) {
    score -= 10;
    maxScore = Math.min(maxScore, 65);
    reasons.push("Umidità / deboli piogge");
  }

  if (windGustsKt > 22 || windSpeedKt > 18) {
    score -= 50;
    reasons.push("Vento forte / raffiche");
  } else if (windGustsKt > 15 || windSpeedKt > 12) {
    score -= 20;
    reasons.push("Vento moderato");
  }

  if (visibilityMinM != null) {
    if (visibilityMinM < 2500) {
      const sortedVisibility = [...daytimeVisibility].sort((a, b) => a.time.localeCompare(b.time));
      const hasCoverage = sortedVisibility.length >= 10;
      const hourlyIntervals = sortedVisibility.slice(0, -1).map((hour, index) => {
        const nextHour = sortedVisibility[index + 1];
        const hourIndex = Number(hour.time.slice(11, 13));
        const isContinuous = nextHour.time.slice(0, 10) === hour.time.slice(0, 10) &&
          Number(nextHour.time.slice(11, 13)) === hourIndex + 1;
        return {
          isContinuous,
          lowVisibility: isContinuous && hour.visibility < 2500 && nextHour.visibility < 2500,
          flyableVisibility: isContinuous && hour.visibility >= 2500 && nextHour.visibility >= 2500,
        };
      });
      let lowVisibilityHours = 0;
      let recoveryHours = 0;
      let maxRecoveryHours = 0;
      for (const interval of hourlyIntervals) {
        if (!interval.isContinuous) {
          recoveryHours = 0;
        }
        if (interval.lowVisibility) {
          lowVisibilityHours += 1;
          recoveryHours = 0;
        } else if (interval.flyableVisibility && interval.isContinuous) {
          recoveryHours += 1;
          maxRecoveryHours = Math.max(maxRecoveryHours, recoveryHours);
        } else {
          recoveryHours = 0;
        }
      }
      const hasFourHourRecovery = maxRecoveryHours >= 4;
      // The daytime window is 12 elapsed hours (07:00–19:00), despite having 13 hourly samples.
      // Count only intervals whose endpoints are both in the same visibility band, matching the displayed timeline.
      // Thus red samples 07:00–13:00 count six intervals; the transition to a marginal 14:00 sample is excluded.
      partialLowVisibility = hasCoverage && lowVisibilityHours <= 6 && hasFourHourRecovery;
      visibilityNotFlyable = !partialLowVisibility;
      if (partialLowVisibility) {
        maxScore = Math.min(maxScore, 65);
        reasons.push("Visibilità sotto 2.500 m in alcune fasce");
      } else {
        reasons.push(`Visibilità ${Math.round(visibilityMinM)} m`);
      }
    } else if (visibilityMinM <= 5000) {
      maxScore = Math.min(maxScore, 65);
      reasons.push(`Visibilità marginale (${(visibilityMinM / 1000).toFixed(1)} km)`);
    } else if (visibilityMinM <= 10000) {
      maxScore = Math.min(maxScore, 89);
      visibilityInfo = `Visibilità buona (${(visibilityMinM / 1000).toFixed(1)} km)`;
    } else {
      visibilityInfo = "Visibilità ottima";
    }
  } else if (weatherCode === 45 || weatherCode === 48) {
    score -= 40;
    reasons.push("Nebbia");
  }

  if (weatherCode === 3) {
    score -= 5;
  }

  score = Math.min(score, maxScore);

  let label = "Ottimo 🟢";
  let color = "#16a34a";
  if (rainNotFlyable || visibilityNotFlyable) {
    label = "Sconsigliato 🔴";
    color = "#dc2626";
  } else if (score < 40) {
    label = "Sconsigliato 🔴";
    color = "#dc2626";
  } else if (score < 70) {
    label = "Marginale 🟡";
    color = "#d97706";
  } else if (score < 90) {
    label = "Buono 🟢";
    color = "#15803d";
  }

  return {
    label,
    color,
    score,
    reasons: reasons.length > 0 ? reasons.join(", ") : "Nessuna criticità",
    visibilityInfo,
  };
}

export async function fetchWeekendWeather(
  lat: number,
  lon: number,
  dates: { friday: Date; saturday: Date; sunday: Date }
) {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,weather_code&hourly=visibility,temperature_2m,dew_point_2m,precipitation,precipitation_probability,weather_code&timezone=Europe%2FRome`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.daily) return null;

    const result: { [key: string]: any } = {};
    const dateKeys = {
      friday: dates.friday.toISOString().split("T")[0],
      saturday: dates.saturday.toISOString().split("T")[0],
      sunday: dates.sunday.toISOString().split("T")[0],
    };

    for (const [dayName, dateStr] of Object.entries(dateKeys)) {
      const idx = data.daily.time.indexOf(dateStr);
      if (idx !== -1) {
        const tempMax = data.daily.temperature_2m_max[idx];
        const tempMin = data.daily.temperature_2m_min[idx];
        const precipSum = data.daily.precipitation_sum[idx] ?? 0;
        const precipProb = data.daily.precipitation_probability_max[idx] ?? 0;
        const windSpeed = data.daily.wind_speed_10m_max[idx] ?? 0;
        const windGusts = data.daily.wind_gusts_10m_max[idx] ?? 0;
        const code = data.daily.weather_code[idx] ?? 0;
        const daytimeVisibility: Array<{ time: string; hourIndex: number; visibility: number }> = (data.hourly?.time ?? [])
          .map((time: string, hourIdx: number) => ({
            time,
            hourIndex: hourIdx,
            visibility: data.hourly.visibility?.[hourIdx],
          }))
          .filter((hour: { time: string; hourIndex: number; visibility: number | null | undefined }): hour is { time: string; hourIndex: number; visibility: number } =>
            hour.time.startsWith(dateStr) && Number(hour.time.slice(11, 13)) >= 7 && Number(hour.time.slice(11, 13)) <= 19 && hour.visibility != null
          );
        const visibilityMinM = daytimeVisibility.length > 0
          ? Math.min(...daytimeVisibility.map(({ visibility }: { visibility: number }) => visibility))
          : null;
        const visibilityPeriods = daytimeVisibility.reduce<Array<{ category: string; start: string; end: string; sum: number; count: number; lastHourIndex: number }>>((periods, hour) => {
          const category = visibilityCategory(hour.visibility);
          const time = hour.time.slice(11, 16);
          const lastPeriod = periods[periods.length - 1];

          if (lastPeriod?.category === category && hour.hourIndex === lastPeriod.lastHourIndex + 1) {
            lastPeriod.end = time;
            lastPeriod.sum += hour.visibility;
            lastPeriod.count += 1;
            lastPeriod.lastHourIndex = hour.hourIndex;
          } else {
            periods.push({ category, start: time, end: time, sum: hour.visibility, count: 1, lastHourIndex: hour.hourIndex });
          }
          return periods;
        }, []);
        const visibilityTimeline = visibilityPeriods.map(({ category, start, end, sum, count }) => ({
          category,
          start,
          end,
          averageVisibilityM: Math.round(sum / count),
        }));

        // Timeline del rischio ghiaccio carburatore nelle ore 07-19: ore consecutive con lo stesso livello; dati mancanti = N/D.
        const carbIcingTimeline = (data.hourly?.time ?? []).reduce(
          (periods: Array<CarbIcingPeriod & { lastHourIndex: number }>, time: string, hourIdx: number) => {
            const h = Number(time.slice(11, 13));
            if (!time.startsWith(dateStr) || h < 7 || h > 19) return periods;
            const risk = carbIcingRisk(data.hourly.temperature_2m?.[hourIdx], data.hourly.dew_point_2m?.[hourIdx]);
            const level = risk ? risk.level : "nd";
            const hhmm = time.slice(11, 16);
            const last = periods[periods.length - 1];
            if (last && last.level === level && hourIdx === last.lastHourIndex + 1) {
              last.end = hhmm;
              last.lastHourIndex = hourIdx;
            } else {
              periods.push({ level, start: hhmm, end: hhmm, cruise: risk?.cruise ?? "N/D", descent: risk?.descent ?? "N/D", lastHourIndex: hourIdx });
            }
            return periods;
          },
          []
        ).map(({ level, start, end, cruise, descent }: CarbIcingPeriod & { lastHourIndex: number }) => ({ level, start, end, cruise, descent }));

        // Condizioni orarie combinate 07-19 (12 fasce): una sola estrazione delle ore, usata da card e mail.
        const hourlyConditions: HourCondition[] = [];
        (data.hourly?.time ?? []).forEach((time: string, hourIdx: number) => {
          const h = Number(time.slice(11, 13));
          if (!time.startsWith(dateStr) || h < FIRST_HOUR || h > LAST_HOUR) return;
          const vis = data.hourly.visibility?.[hourIdx];
          const risk = carbIcingRisk(data.hourly.temperature_2m?.[hourIdx], data.hourly.dew_point_2m?.[hourIdx]);
          const evaluated = evaluateHour(h, {
              visibilityM: typeof vis === "number" ? vis : null,
              carbIcingLevel: risk ? risk.level : "nd",
              tempC: data.hourly.temperature_2m?.[hourIdx],
              dewpointC: data.hourly.dew_point_2m?.[hourIdx],
              carbCruise: risk?.cruise,
              carbDescent: risk?.descent,
              precipMm: data.hourly.precipitation?.[hourIdx],
              precipProb: data.hourly.precipitation_probability?.[hourIdx],
              weatherCode: data.hourly.weather_code?.[hourIdx],
            });
          hourlyConditions.push(evaluated);
          // TEMP-DIAG: da rimuovere
          if (h >= 4 && h <= 9 && dateStr === new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Rome" }).format(new Date())) {
            const pp = evaluated.params?.find((p) => p.id === "precipitation");
            console.log("[DIAG-PRECIP]", JSON.stringify({
              lat, lon, dateStr, h,
              precipMm: data.hourly.precipitation?.[hourIdx],
              precipProb: data.hourly.precipitation_probability?.[hourIdx],
              weatherCode: data.hourly.weather_code?.[hourIdx],
              visibilityM: vis,
              hourSeverity: evaluated.severity,
              precipSeverity: pp?.severity,
              precipNote: evaluated.reasons,
              hasPrecipParam: !!pp,
              lens: { time: data.hourly.time?.length, precipitation: data.hourly.precipitation?.length, weather_code: data.hourly.weather_code?.length },
            }));
          }
        });
        const bestWindows: BestWindows = computeBestWindows(hourlyConditions);

        const wInfo = weatherCodeToText(code);
        const lowVisibility = visibilityMinM != null && visibilityMinM < 2500;
        const visibilityIndicatesFog = lowVisibility && !isPrecipitationWeatherCode(code);
        const weatherText = visibilityIndicatesFog ? "Nebbia" : wInfo.text;
        const weatherEmoji = visibilityIndicatesFog ? "🌫️" : wInfo.emoji;
        const vfr = calculateVfrIndex({
          windSpeedMaxKm: windSpeed,
          windGustsMaxKm: windGusts,
          precipSumMm: precipSum,
          precipProbMax: precipProb,
          weatherCode: code,
          visibilityMinM,
          daytimeVisibility: daytimeVisibility.map(({ time, visibility }) => ({ time, visibility })),
        });

        result[dayName] = {
          dateStr,
          tempMax,
          tempMin,
          precipSum,
          precipProb,
          windSpeed: Math.round(windSpeed),
          windGusts: Math.round(windGusts),
          visibilityMinM,
          visibilityTimeline,
          weatherText,
          weatherEmoji,
          vfrLabel: vfr.label,
          vfrColor: vfr.color,
          vfrScore: vfr.score,
          vfrReasons: vfr.reasons,
          vfrVisibilityInfo: vfr.visibilityInfo,
          carbIcingTimeline,
          hourlyConditions,
          bestWindows,
        };
      }
    }
    return result;
  } catch (err) {
    console.error(`Errore nel recupero meteo da Open-Meteo per lat=${lat}, lon=${lon}:`, err);
    return null;
  }
}

function conditionsText(day: { hourlyConditions?: HourCondition[]; bestWindows?: BestWindows } | null | undefined): string {
  if (!day?.hourlyConditions?.length) return "\n  Condizioni 07–19: dati non disponibili";
  const lines = groupConditions(day.hourlyConditions)
    .filter((g) => g.severity !== 0)
    .map((g) => `\n    ${SEVERITY_EMOJI[sevKey(g.severity)]} ${g.start}–${g.end}: ${g.reasons.join(", ") || SEVERITY_LABELS[sevKey(g.severity)]}`)
    .join("");
  const strip = day.hourlyConditions.map((h) => SEVERITY_EMOJI[sevKey(h.severity)]).join("");
  return `\n  Condizioni 07–19: ${strip}\n  Migliori: ${bestWindowsText(day.bestWindows)}${lines}`;
}

function conditionsHtml(day: { hourlyConditions?: HourCondition[]; bestWindows?: BestWindows } | null | undefined): string {
  if (!day?.hourlyConditions?.length) return `<strong>Condizioni 07–19:</strong> dati non disponibili<br />`;
  const cells = day.hourlyConditions
    .map((h) => {
      const k = sevKey(h.severity);
      return `<td bgcolor="${SEVERITY_COLORS[k]}" title="${String(h.hour).padStart(2, "0")}:00 ${escapeHtml(SEVERITY_LABELS[k])}" style="background-color: ${SEVERITY_COLORS[k]}; height: 14px; font-size: 1px; line-height: 14px; border-left: 1px solid #ffffff;">&nbsp;</td>`;
    })
    .join("");
  const labels = `<table width="100%" cellpadding="0" cellspacing="0" style="font-size: 10px; color: #6b7280; margin-top: 2px;"><tr><td align="left">07</td><td align="center">10</td><td align="center">13</td><td align="center">16</td><td align="right">19</td></tr></table>`;
  const reasons = groupConditions(day.hourlyConditions)
    .filter((g) => g.severity !== 0)
    .map((g) => `<div style="font-size: 12px; color: #4b5563;">${SEVERITY_EMOJI[sevKey(g.severity)]} ${g.start}–${g.end}: ${escapeHtml(g.reasons.join(", ") || SEVERITY_LABELS[sevKey(g.severity)])}</div>`)
    .join("");
  return `<strong>Migliori:</strong> ${escapeHtml(bestWindowsText(day.bestWindows))}
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse; margin-top: 4px;"><tr>${cells}</tr></table>${labels}${reasons}<br />`;
}

function buildWeekendWeatherDigestEmail(args: {
  user: any;
  baseIcao: string;
  baseName: string;
  baseWeather: any;
  nearbyWeather: any[];
  dates: { friday: Date; saturday: Date; sunday: Date };
}) {
  const { baseIcao, baseName, baseWeather, nearbyWeather, dates } = args;

  const formatDate = (d: Date) => {
    return d.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" });
  };

  const subject = `Flight Logbook · Previsioni Meteo Weekend (Ven-Dom) da ${baseIcao.toUpperCase()}`;

  // Fallback testo semplice
  let text = `Bollettino Meteo del Weekend (100km da ${baseIcao.toUpperCase()})\n\n`;
  if (baseWeather.friday) {
    text += `Venerdì: ${baseWeather.friday.weatherEmoji} ${baseWeather.friday.weatherText}, VFR: ${baseWeather.friday.vfrLabel}` +
      (baseWeather.friday.vfrVisibilityInfo ? `\n  ${baseWeather.friday.vfrVisibilityInfo}` : "") +
      conditionsText(baseWeather.friday) + "\n";
  }
  if (baseWeather.saturday) {
    text += `Sabato: ${baseWeather.saturday.weatherEmoji} ${baseWeather.saturday.weatherText}, VFR: ${baseWeather.saturday.vfrLabel}` +
      (baseWeather.saturday.vfrVisibilityInfo ? `\n  ${baseWeather.saturday.vfrVisibilityInfo}` : "") +
      conditionsText(baseWeather.saturday) + "\n";
  }
  if (baseWeather.sunday) {
    text += `Domenica: ${baseWeather.sunday.weatherEmoji} ${baseWeather.sunday.weatherText}, VFR: ${baseWeather.sunday.vfrLabel}` +
      (baseWeather.sunday.vfrVisibilityInfo ? `\n  ${baseWeather.sunday.vfrVisibilityInfo}` : "") +
      conditionsText(baseWeather.sunday) + "\n";
  }

  const formatDayHtml = (dayKey: string, dayLabel: string, data: any) => {
    if (!data) return "";
    return `
      <div style="margin-bottom: 20px; padding: 16px; border-radius: 12px; border: 1px solid #e5e7eb; background-color: #ffffff;">
        <div style="font-weight: 800; font-size: 16px; color: #17324d; margin-bottom: 8px;">
          ${dayLabel}
        </div>
        <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 12px;">
          <span style="font-size: 24px;">${data.weatherEmoji}</span>
          <div>
            <strong>${data.weatherText}</strong> · Temp: ${data.tempMin}°C / ${data.tempMax}°C
          </div>
        </div>
        <div style="font-size: 14px; color: #4b5563; line-height: 1.5;">
          <strong>Vento:</strong> ${data.windSpeed} km/h (Raffiche a ${data.windGusts} km/h)<br />
          <strong>Precipitazioni:</strong> ${data.precipSum} mm (Probabilità: ${data.precipProb}%)<br />
          ${conditionsHtml(data)}
          <strong>Indice Volo VFR:</strong> <span style="color: ${data.vfrColor}; font-weight: bold;">${data.vfrLabel}</span>
          ${data.vfrVisibilityInfo ? `<br /><span style="font-size: 12px; color: #4b5563;">${escapeHtml(data.vfrVisibilityInfo)}</span>` : ""}
          ${
            data.vfrReasons !== "Nessuna criticità"
              ? `<br /><span style="font-size: 12px; color: #b45309; font-weight: bold;">⚠️ Nota: ${data.vfrReasons}</span>`
              : ""
          }
        </div>
      </div>
    `;
  };

  let tableRowsHtml = "";
  for (const apt of nearbyWeather) {
    tableRowsHtml += `
      <tr style="border-bottom: 1px solid #e5e7eb;">
        <td style="padding: 10px 8px; font-weight: bold; font-size: 14px;">
          ${apt.icao} <span style="font-weight: normal; font-size: 12px; color: #6b7280;">(${apt.distanceKm}km)</span>
        </td>
        <td style="padding: 10px 8px; color: ${apt.weather.friday?.vfrColor ?? ""}; font-weight: bold; font-size: 13px;">
          ${apt.weather.friday?.weatherEmoji ?? ""} ${apt.weather.friday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") ?? "N/D"}
        </td>
        <td style="padding: 10px 8px; color: ${apt.weather.saturday?.vfrColor ?? ""}; font-weight: bold; font-size: 13px;">
          ${apt.weather.saturday?.weatherEmoji ?? ""} ${apt.weather.saturday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") ?? "N/D"}
        </td>
        <td style="padding: 10px 8px; color: ${apt.weather.sunday?.vfrColor ?? ""}; font-weight: bold; font-size: 13px;">
          ${apt.weather.sunday?.weatherEmoji ?? ""} ${apt.weather.sunday?.vfrLabel.replace(" 🟢", "").replace(" 🟡", "").replace(" 🔴", "") ?? "N/D"}
        </td>
      </tr>
    `;
  }

  const appUrl = process.env.APP_URL || "http://localhost:3000";
  const briefingUrl = `${appUrl}/briefing?icao=${encodeURIComponent(baseIcao)}#specific-weather`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #1f2937; background-color: #f9fafb;">
      <div style="margin: 0 0 24px; padding: 22px; border-radius: 24px; background: linear-gradient(135deg, #1f6f5b 0%, #114e3f 100%); color: #ffffff;">
        <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.85; margin-bottom: 8px;">
          Bollettino Meteo del Weekend
        </div>
        <div style="font-size: 26px; line-height: 1.1; font-weight: 800; margin-bottom: 8px;">
          Pronti al Volo? ✈️
        </div>
        <div style="font-size: 14px; opacity: 0.95;">
          Previsioni da Venerdì a Domenica nel raggio di 100km dalla tua base di <strong>${baseName} (${baseIcao.toUpperCase()})</strong>.
        </div>
      </div>
      
      <div style="font-size: 18px; font-weight: 800; color: #114e3f; margin: 24px 0 12px;">
        🌤️ Meteo sulla Base (${baseIcao.toUpperCase()})
      </div>
      
      ${formatDayHtml("friday", `Venerdì · ${formatDate(dates.friday)}`, baseWeather.friday)}
      ${formatDayHtml("saturday", `Sabato · ${formatDate(dates.saturday)}`, baseWeather.saturday)}
      ${formatDayHtml("sunday", `Domenica · ${formatDate(dates.sunday)}`, baseWeather.sunday)}
      
      ${
        nearbyWeather.length > 0
          ? `
        <div style="font-size: 18px; font-weight: 800; color: #114e3f; margin: 28px 0 12px;">
          🗺️ Indice Volabilità nei dintorni (100 km)
        </div>
        <div style="border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; background-color: #ffffff; margin-bottom: 24px;">
          <table style="width: 100%; border-collapse: collapse; text-align: left;">
            <thead>
              <tr style="background-color: #f3f4f6; border-bottom: 1px solid #e5e7eb;">
                <th style="padding: 10px 8px; font-size: 12px; text-transform: uppercase; color: #4b5563;">Aeroporto</th>
                <th style="padding: 10px 8px; font-size: 12px; text-transform: uppercase; color: #4b5563;">Ven</th>
                <th style="padding: 10px 8px; font-size: 12px; text-transform: uppercase; color: #4b5563;">Sab</th>
                <th style="padding: 10px 8px; font-size: 12px; text-transform: uppercase; color: #4b5563;">Dom</th>
              </tr>
            </thead>
            <tbody>
              ${tableRowsHtml}
            </tbody>
          </table>
        </div>
      `
          : ""
      }
      
      <div style="text-align: center; margin-top: 32px; margin-bottom: 24px;">
        <a href="${briefingUrl}" style="display: inline-block; background-color: #1f6f5b; color: #ffffff; padding: 12px 28px; border-radius: 12px; font-weight: bold; text-decoration: none; font-size: 15px;">
          Apri Briefing Meteo Completo ↗
        </a>
      </div>
      
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <div style="font-size: 11px; color: #6b7280; text-align: center; line-height: 1.5;">
        Ricevi questa email perché hai impostato ${baseIcao.toUpperCase()} come aeroporto base nel tuo Flight Logbook.<br />
        Le previsioni meteo fornite sono indicative e automatizzate. Consulta sempre i canali meteo aeronautici ufficiali prima di pianificare ed eseguire un volo.
      </div>
    </div>
  `;

  return { subject, text, html };
}

export async function sendWeekendWeatherDigest(
  now = new Date(),
  opts: { force?: boolean; userEmail?: string } = {}
) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: ROME_TIME_ZONE,
    weekday: "long",
  });
  const weekdayName = formatter.format(now);
  if (weekdayName !== "Thursday" && !opts.force) {
    return;
  }

  const { friday, saturday, sunday } = getWeekendDates(now);
  const fridayKey = friday.toISOString().split("T")[0];

  const users = await prisma.user.findMany({
    where: opts.userEmail ? { email: opts.userEmail } : undefined,
    include: { settings: true },
  });

  for (const user of users) {
    const baseIcao = user.settings?.defaultBase;
    if (!baseIcao) continue;

    const jobKey = `weekend-weather-digest-${user.id}-${fridayKey}`;
    const alreadySent = await prisma.dailyJobState.findUnique({
      where: { key: jobKey },
    });
    if (alreadySent && !opts.force) continue;

    let baseName: string;
    let baseLat: number;
    let baseLon: number;

    const knownApt = ITALIAN_AIRPORTS[baseIcao.toUpperCase()];
    if (knownApt) {
      baseName = knownApt.name;
      baseLat = knownApt.lat;
      baseLon = knownApt.lon;
    } else {
      // Base non è un codice ICAO noto (es. campo di volo privato inserito come testo libero):
      // proviamo a geocodificarlo, come già fatto per il briefing meteo manuale.
      const coords = await getCoordinatesFromName(baseIcao);
      if (!coords) continue;
      baseName = baseIcao;
      baseLat = coords.lat;
      baseLon = coords.lon;
    }

    // Recupera meteo base
    const baseWeather = await fetchWeekendWeather(baseLat, baseLon, { friday, saturday, sunday });
    if (!baseWeather) continue;

    // Trova aeroporti entro 100km (max 4)
    const nearby = getAirportsWithinRadiusOfCoords(baseLat, baseLon, 100, knownApt ? baseIcao : undefined).slice(0, 4);
    const nearbyWeather = [];
    for (const apt of nearby) {
      const weather = await fetchWeekendWeather(apt.lat, apt.lon, { friday, saturday, sunday });
      if (weather) {
        nearbyWeather.push({
          icao: apt.icao,
          name: apt.name,
          distanceKm: apt.distanceKm,
          weather,
        });
      }
    }

    const email = buildWeekendWeatherDigestEmail({
      user,
      baseIcao,
      baseName,
      baseWeather,
      nearbyWeather,
      dates: { friday, saturday, sunday },
    });

    try {
      await sendUserEmail({
        userId: user.id,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });

      console.log(`[daily-jobs] Email meteo weekend inviata con successo a ${user.email} (${user.id})`);

      if (!alreadySent) {
        await prisma.dailyJobState.create({
          data: {
            key: jobKey,
            lastRunDateKey: getRomeDateKey(now),
            lastRunAt: now,
          },
        });
      }
    } catch (err) {
      console.error(`[daily-jobs] Errore nell'invio dell'email meteo weekend a ${user.email}:`, err);
    }
  }
}

// --- SERVIZIO PROMEMORIA BASE MANCANTE (OGNI 6 MESI) ---

function buildNoBaseReminderEmail(user: any) {
  const subject = `Flight Logbook · Imposta la tua Base di Volo per sbloccare più funzioni ✈️`;

  const appUrl = process.env.APP_URL || "http://localhost:3000";
  const settingsUrl = `${appUrl}/settings`;

  const text =
    `Ciao${user.fullName ? ` ${user.fullName}` : ""},\n\n` +
    `Abbiamo notato che non hai ancora impostato il tuo aeroporto base nel tuo profilo.\n\n` +
    `Configurare un aeroporto base (es. LIME, LIML) ti permette di:\n` +
    `- Avere il luogo di partenza dei nuovi voli precompilato automaticamente sul logbook.\n` +
    `- Ricevere il Briefing Meteo del Weekend ogni giovedì mattina entro 100km dalla tua base.\n` +
    `- Vedere la tua base sulla mappa dei voli e usufruire delle future funzionalità personalizzate.\n\n` +
    `Impostala subito qui: ${settingsUrl}\n\n` +
    `Buon volo,\nIl Team di Flight Logbook`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #1f2937; background-color: #f9fafb;">
      <div style="margin: 0 0 24px; padding: 22px; border-radius: 24px; background: linear-gradient(135deg, #17324d 0%, #244a70 100%); color: #ffffff;">
        <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.85; margin-bottom: 8px;">
          Suggerimento del Profilo
        </div>
        <div style="font-size: 26px; line-height: 1.1; font-weight: 800; margin-bottom: 8px;">
          Configura la tua Base 📍
        </div>
        <div style="font-size: 14px; opacity: 0.95;">
          Sblocca il pieno potenziale del tuo logbook e dei briefing meteo automatizzati.
        </div>
      </div>
      
      <p style="font-size: 15px; line-height: 1.6; color: #374151;">
        Ciao${user.fullName ? ` <strong>${user.fullName}</strong>` : ""},
      </p>
      <p style="font-size: 15px; line-height: 1.6; color: #374151;">
        Abbiamo notato che non hai ancora inserito un **aeroporto o campo di volo base** nelle tue impostazioni. Impostarlo richiede solo pochi secondi ma sblocca funzionalità utilissime:
      </p>
      
      <ul style="font-size: 14px; line-height: 1.6; color: #374151; padding-left: 20px; margin-bottom: 24px;">
        <li style="margin-bottom: 8px;">
          <strong>Precompilazione logbook:</strong> Il luogo di partenza dei tuoi nuovi voli sarà precompilato automaticamente con la tua base per farti risparmiare tempo.
        </li>
        <li style="margin-bottom: 8px;">
          <strong>Briefing Meteo del Weekend:</strong> Riceverai ogni giovedì mattina una notifica email con le condizioni VFR stimate per venerdì, sabato e domenica in un raggio di 100 km dalla tua base.
        </li>
        <li style="margin-bottom: 8px;">
          <strong>Mappa dei voli:</strong> La tua base sarà evidenziata con 🏠 sulla mappa interattiva, insieme alle destinazioni raggiunte.
        </li>
      </ul>
      
      <div style="text-align: center; margin: 32px 0 24px;">
        <a href="${settingsUrl}" style="display: inline-block; background-color: #0284c7; color: #ffffff; padding: 12px 28px; border-radius: 12px; font-weight: bold; text-decoration: none; font-size: 15px; box-shadow: 0 4px 12px rgba(2, 132, 199, 0.2);">
          Imposta Aeroporto Base Adesso ↗
        </a>
      </div>
      
      <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
      <div style="font-size: 11px; color: #6b7280; text-align: center; line-height: 1.5;">
        Ricevi questo promemoria periodico perché non hai ancora configurato un aeroporto preferito nel tuo profilo di Flight Logbook. Puoi disattivarlo in qualsiasi momento inserendo una base.
      </div>
    </div>
  `;

  return { subject, text, html };
}

export async function checkAndSendNoBaseReminders(now = new Date()) {
  const users = await prisma.user.findMany({
    include: { settings: true },
  });

  const SIX_MONTHS_MS = 180 * 24 * 60 * 60 * 1000;

  for (const user of users) {
    // Stesse condizioni dell'avviso a schermo nel logbook (components/base-setup-prompt.tsx):
    // solo utenti che hanno completato l'onboarding e non hanno una base.
    if (!user.settings?.onboardingCompleted) {
      continue;
    }
    const hasBase = !!user.settings.defaultBase?.trim();
    if (hasBase) {
      continue;
    }

    const jobKey = `no-base-reminder-${user.id}`;
    const jobState = await prisma.dailyJobState.findUnique({
      where: { key: jobKey },
    });

    const shouldSend =
      !jobState ||
      (jobState.lastRunAt
        ? now.getTime() - new Date(jobState.lastRunAt).getTime() >= SIX_MONTHS_MS
        : true);

    if (!shouldSend) {
      continue;
    }

    const email = buildNoBaseReminderEmail(user);

    try {
      await sendUserEmail({
        userId: user.id,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });

      console.log(`[daily-jobs] Promemoria base mancante inviato con successo a ${user.email} (${user.id})`);

      await prisma.dailyJobState.upsert({
        where: { key: jobKey },
        update: {
          lastRunDateKey: getRomeDateKey(now),
          lastRunAt: now,
        },
        create: {
          key: jobKey,
          lastRunDateKey: getRomeDateKey(now),
          lastRunAt: now,
        },
      });
    } catch (err) {
      console.error(`[daily-jobs] Errore nell'invio del promemoria base a ${user.email}:`, err);
    }
  }
}


async function tickDailyJobs() {
  const state = getSchedulerState();
  const now = new Date();
  const todayKey = getRomeDateKey(now);
  const romeNow = getRomeDateTimeParts(now);

  try {
    await checkAndSendTimedReminders(now);
  } catch (error) {
    console.error("[daily-jobs] Errore durante l'invio dei promemoria pianificati", error);
  }

  try {
    await checkAndSendPreFlightWeatherEmails(now);
  } catch (error) {
    console.error("[daily-jobs] Errore durante l'invio delle email meteo pre-volo", error);
  }


  if (state.lastRunDateKey === todayKey) {
    return;
  }

  if (romeNow.hour < DAILY_RUN_HOUR) {
    return;
  }

  try {
    const persistedLastRunDateKey = await getPersistedLastRunDateKey();

    if (persistedLastRunDateKey === todayKey) {
      state.lastRunDateKey = todayKey;
      return;
    }

    await runDailyJobs(now);
    await savePersistedLastRun(now, todayKey);
    state.lastRunDateKey = todayKey;
  } catch (error) {
    console.error("[daily-jobs] Errore durante l'esecuzione giornaliera", error);
    state.lastRunDateKey = null;
  }
}

export function startDailyJobsScheduler() {
  const state = getSchedulerState();

  if (state.started) {
    return;
  }

  state.started = true;

  void tickDailyJobs();

  state.intervalId = setInterval(() => {
    void tickDailyJobs();
  }, ONE_MINUTE_MS);

  console.log(`[daily-jobs] Scheduler giornaliero avviato (run alle ${String(DAILY_RUN_HOUR).padStart(2, "0")}:00 ${ROME_TIME_ZONE})`);
}
