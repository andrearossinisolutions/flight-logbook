"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Route } from "next";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/require-user";
import { resolveCoords } from "@/lib/place-coords";
import { parseRomeDateTime } from "@/lib/utils";

const PAGE = "/prossimamente";

function fail(formData: FormData, message: string): never {
  // I valori inseriti tornano nel form.
  const params = new URLSearchParams({ error: message });
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("$") && typeof value === "string" && value) params.append(key, value);
  }
  redirect(`${PAGE}?${params.toString()}` as Route);
}

export async function saveFlightIdea(formData: FormData) {
  const user = await requireUser();
  const field = (name: string) => String(formData.get(name) ?? "").trim();

  const id = field("id");
  const existing = id ? await prisma.flightIdea.findFirst({ where: { id, userId: user.id } }) : null;
  if (id && !existing) fail(formData, "Volo non trovato.");

  const takeoffPlace = field("takeoffPlace");
  const arrivalPlace = field("arrivalPlace");
  const stops = field("intermediatePlaces").split(",").map((s) => s.trim()).filter(Boolean);
  if (!takeoffPlace || !arrivalPlace) fail(formData, "Indica partenza e destinazione.");
  if (takeoffPlace.includes(",") || arrivalPlace.includes(",")) fail(formData, "Partenza e destinazione non possono contenere virgole.");
  if (stops.length > 8) fail(formData, "Al massimo 8 tappe.");

  const minutes = (name: string, min: number, label: string) => {
    const value = Number(field(name) || 0);
    if (!Number.isInteger(value) || value < min || value > 600) {
      fail(formData, `${label}: inserisci un numero di minuti tra ${min} e 600.`);
    }
    return value;
  };
  const outboundMinutes = minutes("outboundMinutes", 5, "Durata andata");
  const returnMinutes = minutes("returnMinutes", 0, "Durata ritorno");
  const stopMinutes = minutes("stopMinutes", 0, "Sosta");

  const weekdays = [...new Set(formData.getAll("weekdays").map(Number))].filter((d) => d >= 1 && d <= 7).sort();
  if (weekdays.length === 0) fail(formData, "Scegli almeno un giorno della settimana.");

  const dayPartRaw = field("dayPart");
  const dayPart = ["MORNING", "AFTERNOON"].includes(dayPartRaw) ? dayPartRaw : "ANY";

  const partnershipAircraftId = field("partnershipAircraftId") || null;
  if (partnershipAircraftId) {
    const aircraft = await prisma.partnershipAircraft.findFirst({
      where: { id: partnershipAircraftId, partnership: { members: { some: { userId: user.id } } } },
      select: { id: true },
    });
    if (!aircraft) fail(formData, "Aereo non valido.");
  }

  const validUntilRaw = field("validUntil");
  const validUntil = validUntilRaw ? parseRomeDateTime(`${validUntilRaw}T12:00`) : null;

  // Coordinate risolte al salvataggio, usando anche i luoghi personalizzati.
  const customLocations = await prisma.customLocation.findMany({ where: { userId: user.id } });
  const points: Array<{ name: string; lat: number; lon: number }> = [];
  for (const name of [takeoffPlace, ...stops, arrivalPlace]) {
    const coords = await resolveCoords(name, customLocations, 8000);
    if (!coords) fail(formData, `Luogo non trovato: «${name}». Aggiungilo ai luoghi personalizzati o usa un codice ICAO.`);
    points.push({ name, ...coords });
  }

  const data = {
    title: field("title").slice(0, 100) || null,
    takeoffPlace,
    arrivalPlace,
    intermediatePlaces: stops.join(",") || null,
    pointsJson: JSON.stringify(points),
    outboundMinutes,
    returnMinutes,
    stopMinutes,
    weekdays: weekdays.join(","),
    dayPart,
    partnershipAircraftId,
    notes: field("notes").slice(0, 1000) || null,
    validUntil,
  };

  if (existing) {
    await prisma.flightIdea.update({ where: { id: existing.id }, data });
  } else {
    await prisma.flightIdea.create({ data: { ...data, userId: user.id } });
  }

  revalidatePath(PAGE);
  redirect(PAGE as Route);
}

export async function toggleFlightIdeaPause(formData: FormData) {
  const user = await requireUser();
  const id = String(formData.get("id") ?? "");
  const idea = await prisma.flightIdea.findFirst({ where: { id, userId: user.id } });
  if (!idea) throw new Error("Volo non trovato.");
  await prisma.flightIdea.update({ where: { id: idea.id }, data: { paused: !idea.paused } });
  revalidatePath(PAGE);
}

export async function deleteFlightIdea(formData: FormData) {
  const user = await requireUser();
  const id = String(formData.get("id") ?? "");
  const result = await prisma.flightIdea.deleteMany({ where: { id, userId: user.id } });
  if (result.count === 0) throw new Error("Volo non trovato.");
  revalidatePath(PAGE);
}
