"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/require-user";
import { resolveCoords } from "@/lib/place-coords";
import { parseRomeDateTime, formatDateInput, formatDateDisplay, formatTimeDisplay } from "@/lib/utils";
import { computeIdeaDurations, hasLandingStop, type IdeaFormData } from "@/lib/flight-idea-form";
import { ideaBlockReason, findOwnDraftBooking } from "@/lib/flight-idea-draft";

export type SaveIdeaResult = { error?: string; confirm?: string; bookingId?: string };

/** Salva il form del volo in «Prossimamente». Gli errori tornano al form, senza perdere i dati. */
export async function saveFlightIdea(formData: FormData): Promise<SaveIdeaResult> {
  const user = await requireUser();
  const field = (name: string) => String(formData.get(name) ?? "").trim();

  const movementId = field("movementId");
  const ideaId = field("flightIdeaId");

  // Bozza da cui togliere la data.
  const movement = movementId
    ? await prisma.movement.findFirst({
        where: { id: movementId, userId: user.id },
        include: { flight: { include: { gpxFiles: { select: { id: true } }, acarsSession: true } } },
      })
    : null;
  if (movementId) {
    const reason = movement ? ideaBlockReason(user.id, movement) : "Volo non trovato.";
    if (reason) return { error: reason };
  }

  const existing = movement
    ? await prisma.flightIdea.findFirst({ where: { movementId: movement.id, userId: user.id } })
    : ideaId
      ? await prisma.flightIdea.findFirst({ where: { id: ideaId, userId: user.id, movementId: null } })
      : null;
  if (ideaId && !movement && !existing) return { error: "Volo in Prossimamente non trovato." };

  const takeoffPlace = field("takeoffPlace");
  const arrivalPlace = field("arrivalPlace");
  const stops = field("intermediatePlaces").split(",").map((s) => s.trim()).filter(Boolean);
  if (!takeoffPlace || !arrivalPlace) return { error: "Indica luogo di decollo e di arrivo." };
  if (takeoffPlace.includes(",") || arrivalPlace.includes(",")) return { error: "Decollo e arrivo non possono contenere virgole." };
  if (stops.length > 8) return { error: "Al massimo 8 tappe." };

  const whole = (name: string, fallback = 0) => {
    const raw = field(name);
    const value = raw ? Number(raw) : fallback;
    return Number.isInteger(value) && value >= 0 ? value : null;
  };
  const manualHours = whole("manualHours");
  const manualMinutes = whole("manualMinutes");
  const warmupMinutes = whole("warmupMinutes");
  if (manualHours === null || manualMinutes === null || manualMinutes > 59 || warmupMinutes === null) {
    return { error: "Controlla ore, minuti e riscaldamento." };
  }
  if (manualHours * 60 + manualMinutes <= 0) return { error: "La durata del volo deve essere maggiore di zero." };

  const stopMinutes = whole("ideaStopMinutes", 60);
  if (stopMinutes === null || stopMinutes > 600) return { error: "Sosta: inserisci un numero di minuti tra 0 e 600." };

  const routeMode = field("routeMode") === "DOUBLE" ? "DOUBLE" : "SINGLE";
  const overflightPlaces = field("overflightPlaces");
  const { outboundMinutes, returnMinutes } = computeIdeaDurations({
    routeMode,
    manualHours,
    manualMinutes,
    warmupMinutes,
    landingStop: hasLandingStop(stops, overflightPlaces),
    stopMinutes,
  });
  if (outboundMinutes > 720) return { error: "La durata del volo è troppo lunga per una giornata." };

  const weekdays = [...new Set(formData.getAll("ideaWeekdays").map(Number))].filter((d) => d >= 1 && d <= 7).sort();
  if (weekdays.length === 0) return { error: "Scegli almeno un giorno della settimana." };

  const dayPartRaw = field("ideaDayPart");
  const dayPart = ["MORNING", "AFTERNOON"].includes(dayPartRaw) ? dayPartRaw : "ANY";

  const validUntilRaw = field("ideaValidUntil");
  const validUntil = validUntilRaw ? parseRomeDateTime(`${validUntilRaw}T12:00`) : null;
  if (validUntilRaw && (!validUntil || validUntilRaw < formatDateInput(new Date()))) {
    return { error: "«Valido fino al» non può essere nel passato." };
  }

  const instructorMinutes = whole("instructorMinutes");
  if (instructorMinutes === null) return { error: "Controlla i minuti istruttore." };

  const aircraftRegistration = field("aircraftRegistration").toUpperCase();
  const companyAircraft = aircraftRegistration
    ? await prisma.partnershipAircraft.findFirst({
        where: { registration: aircraftRegistration, partnership: { members: { some: { userId: user.id } } } },
        select: { id: true },
      })
    : null;

  // Coordinate risolte al salvataggio, usando anche i luoghi personalizzati.
  const customLocations = await prisma.customLocation.findMany({ where: { userId: user.id } });
  const points: Array<{ name: string; lat: number; lon: number }> = [];
  for (const name of [takeoffPlace, ...stops, arrivalPlace]) {
    const coords = await resolveCoords(name, customLocations, 8000);
    if (!coords) return { error: `Luogo non trovato: «${name}». Aggiungilo ai luoghi personalizzati o usa un codice ICAO.` };
    points.push({ name, ...coords });
  }

  const form: IdeaFormData = {
    routeMode,
    manualHours: field("manualHours"),
    manualMinutes: field("manualMinutes"),
    warmupMinutes: String(warmupMinutes),
    overflightPlaces,
    aircraftRegistration,
    aircraftType: field("aircraftType"),
    passengerName: field("passengerName"),
    instructorName: field("instructorName"),
    instructorMinutes: field("instructorMinutes"),
  };

  const data = {
    takeoffPlace,
    arrivalPlace,
    intermediatePlaces: stops.join(",") || null,
    pointsJson: JSON.stringify(points),
    outboundMinutes,
    returnMinutes,
    stopMinutes,
    weekdays: weekdays.join(","),
    dayPart,
    partnershipAircraftId: companyAircraft?.id ?? null,
    notes: field("notes").slice(0, 1000) || null,
    formJson: JSON.stringify(form),
    validUntil,
  };

  if (movement?.flight) {
    const flightId = movement.flight.id;
    const booking = await findOwnDraftBooking(user.id, { date: movement.date, flight: movement.flight });
    if (booking && field("confirmBookingId") !== booking.id) {
      const when = (date: Date) => `${formatDateDisplay(date)} ${formatTimeDisplay(date)}`;
      return {
        confirm: `Togliendo la data verrà cancellata la prenotazione dell'aereo dal ${when(booking.startTime)} al ${when(booking.endTime)}. Continuare?`,
        bookingId: booking.id,
      };
    }

    const blocked = await prisma.$transaction(async (tx) => {
      // Ricontrollo nella transazione: nel frattempo ACARS o GPX possono aver registrato dati.
      const current = await tx.movement.findFirst({
        where: { id: movement.id, userId: user.id },
        include: { flight: { include: { gpxFiles: { select: { id: true } }, acarsSession: true } } },
      });
      const reason = current ? ideaBlockReason(user.id, current) : "Volo non trovato.";
      if (reason) return reason;

      if (existing) {
        await tx.flightIdea.update({ where: { id: existing.id }, data: { ...data, movementId: null, paused: false } });
      } else {
        await tx.flightIdea.create({ data: { ...data, userId: user.id } });
      }
      // Come nell'eliminazione di un movimento: transazione collegata, volo (GPX e ACARS a cascata), movimento.
      await tx.partnershipTransaction.deleteMany({ where: { flightId } });
      await tx.flight.delete({ where: { movementId: movement.id } });
      await tx.movement.delete({ where: { id: movement.id } });
      if (booking) await tx.partnershipBooking.delete({ where: { id: booking.id } });
      return null;
    });
    if (blocked) return { error: blocked };
  } else if (existing) {
    await prisma.flightIdea.update({ where: { id: existing.id }, data });
  } else {
    await prisma.flightIdea.create({ data: { ...data, userId: user.id } });
  }

  revalidatePath("/logbook");
  redirect("/logbook");
}

export async function toggleFlightIdeaPause(formData: FormData) {
  const user = await requireUser();
  const id = String(formData.get("id") ?? "");
  const idea = await prisma.flightIdea.findFirst({ where: { id, userId: user.id } });
  if (!idea) throw new Error("Volo non trovato.");
  await prisma.flightIdea.update({ where: { id: idea.id }, data: { paused: !idea.paused } });
  revalidatePath("/logbook");
}

export async function deleteFlightIdea(formData: FormData) {
  const user = await requireUser();
  const id = String(formData.get("id") ?? "");
  const result = await prisma.flightIdea.deleteMany({ where: { id, userId: user.id } });
  if (result.count === 0) throw new Error("Volo non trovato.");
  revalidatePath("/logbook");
}
