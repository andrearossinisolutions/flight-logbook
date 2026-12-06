"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/require-user";
import { getLogbookPage } from "@/lib/logbook-data";
import { buildLogbookRows } from "@/app/logbook/logbook-rows";

export async function loadMoreLogbookRows(filter: string | undefined, cursor: string | null) {
  const user = await requireUser();
  const cleanFilter = typeof filter === "string" && filter ? filter : undefined;
  const page = await getLogbookPage(user.id, cleanFilter, cursor);
  const rows = await buildLogbookRows(user, page.items);
  return { rows, nextCursor: page.nextCursor };
}

export async function deleteCompanyPayment(formData: FormData) {
  const user = await requireUser();
  const transactionId = String(formData.get("transactionId") ?? "").trim();
  if (!transactionId) throw new Error("Pagamento mancante.");

  const payment = await prisma.partnershipTransaction.findFirst({
    where: {
      id: transactionId,
      type: "MEMBER_EXPENSE",
      flightId: null,
      fuelLogId: null,
      maintenanceLogId: null,
    },
  });
  if (!payment) throw new Error("Pagamento non trovato.");

  const membership = await prisma.partnershipMember.findUnique({
    where: {
      partnershipId_userId: { partnershipId: payment.partnershipId, userId: user.id },
    },
  });
  if (!membership) throw new Error("Non fai parte della società di questo pagamento.");

  const canDelete = payment.userId === user.id || membership.role === "ADMIN";
  if (!canDelete) throw new Error("Puoi eliminare solo i pagamenti registrati da te (o essere amministratore).");

  await prisma.partnershipTransaction.delete({ where: { id: payment.id } });

  revalidatePath("/logbook");
  revalidatePath(`/societa/${payment.partnershipId}`);
}

export async function deleteMovement(formData: FormData) {
  const user = await requireUser();
  const movementId = String(formData.get("movementId") ?? "");

  if (!movementId) {
    throw new Error("ID movimento mancante.");
  }

  const movement = await prisma.movement.findFirst({
    where: {
      id: movementId,
      userId: user.id,
    },
    include: {
      flight: true,
    },
  });

  if (!movement) {
    throw new Error("Movimento non trovato.");
  }

  await prisma.$transaction(async (tx) => {
    if (movement.flight) {
      // Rifornimento in rotta collegato al volo: va rimosso con il volo (anche a cascata nel database)
      await tx.partnershipTransaction.deleteMany({ where: { flightId: movement.flight.id } });
      await tx.flight.delete({
        where: { movementId: movement.id },
      });
    }

    await tx.movement.delete({
      where: { id: movement.id },
    });
  });

  revalidatePath("/logbook");
  redirect("/logbook");
}

export async function deleteBookingAction(formData: FormData) {
  const user = await requireUser();
  const bookingId = String(formData.get("bookingId") ?? "");

  if (!bookingId) {
    throw new Error("ID prenotazione mancante.");
  }

  const booking = await prisma.partnershipBooking.findFirst({
    where: {
      id: bookingId,
      userId: user.id,
    },
  });

  if (!booking) {
    throw new Error("Prenotazione non trovata.");
  }

  await prisma.partnershipBooking.delete({
    where: { id: booking.id },
  });

  revalidatePath("/logbook");
  redirect("/logbook");
}

export async function bookPlannedFlight(formData: FormData) {
  const user = await requireUser();
  const movementId = String(formData.get("movementId") ?? "");

  if (!movementId) {
    throw new Error("ID movimento mancante.");
  }

  const movement = await prisma.movement.findFirst({
    where: {
      id: movementId,
      userId: user.id,
      type: "FLIGHT",
    },
    include: {
      flight: {
        include: {
          partnershipAircraft: true,
        },
      },
    },
  });

  if (!movement || !movement.flight || !movement.flight.partnershipAircraftId || !movement.flight.partnershipAircraft) {
    throw new Error("Volo societario non trovato o dati mancanti.");
  }

  const flight = movement.flight;
  const aircraftId = flight.partnershipAircraftId;
  if (aircraftId === null) {
    throw new Error("Aereo societario non associato al volo.");
  }
  const partnershipAircraft = flight.partnershipAircraft;
  if (partnershipAircraft === null) {
    throw new Error("Associazione società aereo non trovata.");
  }
  const flightStart = new Date(movement.date);
  const flightEnd = new Date(flightStart.getTime() + flight.durationMinutes * 60 * 1000);

  // Check overlap for the same aircraft
  const overlappingBooking = await prisma.partnershipBooking.findFirst({
    where: {
      aircraftId: aircraftId,
      startTime: {
        lt: flightEnd,
      },
      endTime: {
        gt: flightStart,
      },
    },
    include: {
      user: true,
    },
  });

  if (overlappingBooking) {
    const occupantName = overlappingBooking.user.fullName || overlappingBooking.user.email;
    redirect(`/logbook?error=${encodeURIComponent(`L'aereo è già prenotato da ${occupantName} nel periodo selezionato.`)}`);
  }

  await prisma.partnershipBooking.create({
    data: {
      partnershipId: partnershipAircraft.partnershipId,
      userId: user.id,
      aircraftId: aircraftId,
      startTime: flightStart,
      endTime: flightEnd,
      notes: movement.notes ? `Volo pianificato: ${movement.notes}` : "Prenotazione da volo pianificato",
    },
  });

  revalidatePath("/logbook");
  redirect(`/logbook?success=${encodeURIComponent("Prenotazione registrata con successo!")}`);
}
