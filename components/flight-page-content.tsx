import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { AppShell } from "@/components/app-shell";
import FlightForm from "@/components/flight-form";
import { prisma } from "@/lib/prisma";
import { canAccessFlightMovement } from "@/lib/flight-access";
import { saveGpxFiles, validateGpxFile } from "@/lib/flight-gpx";
import { requireUser } from "@/lib/require-user";
import {
  buildFlightInitialValues,
  parseFlightFormData,
  splitMinutes,
  type FlightFormValues,
} from "@/lib/flight-form";
import { defaultWarmupMinutesForDate, formatDateInput, formatDateTimeInput, parseRomeDateTime } from "@/lib/utils";
import { ideaFormValues } from "@/lib/flight-idea-form";
import { ideaBlockReason } from "@/lib/flight-idea-draft";
import { saveFlightIdea } from "@/app/prossimamente/actions";
import { MovementType, Prisma } from "@prisma/client";
import {
  fuelExpenseDescription,
  parseNonNegative,
  realBurnLiters,
  resolveFuelPriceSnapshot,
} from "@/lib/fuel";
import { acarsDataFromSession, flightEnRouteLiters, ownRefuelLiters } from "@/lib/acars-states";
import { computeCompanyCosts, isFuelExpenseEligible, validateFuelLimits } from "@/lib/flight-costs";

type FlightPageContentProps =
  | {
      mode: "create";
      bookingId?: string;
      /** Volo «Prossimamente» da programmare. */
      flightIdeaId?: string;
      /** Modifica del volo «Prossimamente» (spunta attiva). */
      editIdea?: boolean;
      prefillDate?: string;
      prefillNotes?: string;
      prefillIsDraft?: boolean;
      backTo?: string;
    }
  | {
      mode: "edit";
      movementId: string;
      backTo?: string;
    };

export default async function FlightPageContent(
  props: FlightPageContentProps
) {
  const user = await requireUser();
  const settings = user.settings;

  const booking = (props.mode === "create" && props.bookingId)
    ? await prisma.partnershipBooking.findUnique({
        where: { id: props.bookingId },
        include: {
          aircraft: true,
          partnership: true,
        },
      })
    : null;

  // Solo un'idea dell'utente e non ancora programmata.
  const flightIdea = (props.mode === "create" && props.flightIdeaId)
    ? await prisma.flightIdea.findFirst({
        where: { id: props.flightIdeaId, userId: user.id, movementId: null },
      })
    : null;

  let movementToEdit = null;
  let targetUserId = user.id;

  if (props.mode === "edit") {
    const m = await prisma.movement.findUnique({
      where: { id: props.movementId },
      include: { flight: { include: { gpxFiles: { select: { id: true, name: true, size: true } }, acarsSession: true } } }
    });
    if (m && m.type === "FLIGHT") {
      const isAuthorized = await canAccessFlightMovement(user.id, m);

      if (isAuthorized) {
        movementToEdit = m;
        targetUserId = m.userId;
      }
    }
  }

  // Dati ACARS salvati del volo (tratte, rifornimenti): letti qui perché dentro l'azione il tipo di movementToEdit non si inferisce.
  const acarsSaved = acarsDataFromSession(movementToEdit?.flight?.acarsSession ?? null);

  let linkedBooking =
    props.mode === "edit" && movementToEdit?.flight?.bookingId
      ? await prisma.partnershipBooking.findUnique({
          where: { id: movementToEdit.flight.bookingId },
          select: { id: true, startTime: true, endTime: true },
        })
      : null;

  // Older flights were never explicitly linked (Flight.bookingId), but the logbook
  // detects them as booked by matching aircraft + overlapping time window. Fall back
  // to that same matching so the edit page also recognizes them as already booked.
  if (!linkedBooking && props.mode === "edit" && movementToEdit?.flight?.partnershipAircraftId) {
    const flightStart = movementToEdit.date;
    const flightEnd = new Date(flightStart.getTime() + movementToEdit.flight.durationMinutes * 60 * 1000);

    linkedBooking = await prisma.partnershipBooking.findFirst({
      where: {
        aircraftId: movementToEdit.flight.partnershipAircraftId,
        startTime: { lt: flightEnd },
        endTime: { gt: flightStart },
      },
      select: { id: true, startTime: true, endTime: true },
    });
  }

  const movements = await prisma.movement.findMany({
    where: { userId: targetUserId },
    select: {
      id: true,
      amount: true,
      type: true,
      notes: true,
      date: true,
      isDraft: true,
      flight: true,
    },
  });

  const partnershipMemberships = await prisma.partnershipMember.findMany({
    where: { userId: user.id },
    include: {
      partnership: {
        include: {
          aircrafts: true,
          members: {
            include: { user: { select: { id: true, fullName: true, email: true } } },
          },
        },
      },
    },
  });

  // Società in cui l'utente è admin: può registrare un volo a nome di un altro socio (solo in creazione).
  const pilotOptions =
    props.mode === "create"
      ? partnershipMemberships
          .filter(pm => pm.role === "ADMIN")
          .map(pm => ({
            partnershipId: pm.partnership.id,
            members: pm.partnership.members
              .map(m => ({ id: m.userId, name: m.user.fullName || m.user.email }))
              .sort((a, b) => a.name.localeCompare(b.name, "it")),
          }))
      : [];

  const partnershipAircrafts = partnershipMemberships.flatMap(pm => 
    (pm.partnership.aircrafts || []).map(a => ({
      id: a.id,
      registration: a.registration,
      type: a.type,
      hourlyFuelCost: Number(a.hourlyFuelCost),
      hourlyMaintCost: Number(a.hourlyMaintCost),
      hourlyEngineFund: Number(a.hourlyEngineFund),
      tankCapacityLiters: a.tankCapacityLiters,
      hangarCapacityLiters: a.hangarCapacityLiters,
      fuelPricePerLiter: a.fuelPricePerLiter,
      disableSharedFund: pm.partnership.disableSharedFund,
      partnershipId: pm.partnership.id,
    }))
  );

  const rentalAircrafts = (user.rentalAircrafts || []).map(a => ({
    id: a.id,
    registration: a.registration,
    type: a.type,
    hourlyCost: Number(a.hourlyCost),
  }));

  const currentBalance = movements
    .filter((m) => m.type !== "SERVICE" && !m.isDraft)
    .reduce((acc, item) => acc + Number(item.amount), 0);

  const totalFlightMinutes = movements
    .filter((m) => m.type === "FLIGHT" && !m.isDraft)
    .reduce(
      (acc, item) => acc + (item.flight?.durationMinutes ?? 0),
      0
  );

  const visitedPlacesSet = new Set<string>();
  for (const m of movements) {
    if (m.type === "FLIGHT" && m.flight) {
      if (m.flight.takeoffPlace) {
        visitedPlacesSet.add(m.flight.takeoffPlace.trim().toUpperCase());
      }
      if (m.flight.arrivalPlace) {
        visitedPlacesSet.add(m.flight.arrivalPlace.trim().toUpperCase());
      }
    }
  }
  const visitedPlaces = Array.from(visitedPlacesSet).sort();

  if (props.mode === "edit" && (!movementToEdit || !movementToEdit.flight)) {
    redirect("/logbook");
  }

  async function saveFlight(formData: FormData) {
    "use server";

    const user = await requireUser();
    const parsed = parseFlightFormData(formData);
    const bookingId = formData.get("bookingId") ? String(formData.get("bookingId")).trim() : null;
    const backTo = formData.get("backTo") ? String(formData.get("backTo")).trim() : null;
    const addBookingChecked = formData.get("addBooking") === "on";
    const bookingStartRaw = String(formData.get("bookingStartTime") ?? "").trim();
    const bookingEndRaw = String(formData.get("bookingEndTime") ?? "").trim();
    let partnershipId: string | null = null;

    const uploadedGpxFiles = formData
      .getAll("gpxFiles")
      .filter((f): f is File => f instanceof File && f.size > 0);

    const partnershipAircraft = partnershipAircrafts.find(a => a.registration === parsed.aircraftRegistration);

    // Volo per un altro socio: solo in creazione, aereo di società, utente ADMIN di quella società,
    // pilota membro della stessa società. Tutto riverificato sul DB (il form non è affidabile).
    let ownerUserId = user.id;
    let createdById: string | null = null;
    const pilotUserIdRaw = String(formData.get("pilotUserId") ?? "").trim();
    if (props.mode === "create" && pilotUserIdRaw && pilotUserIdRaw !== user.id) {
      if (!partnershipAircraft) {
        throw new Error("Puoi registrare un volo per un altro socio solo con un aereo di società.");
      }
      const dbAircraft = await prisma.partnershipAircraft.findUnique({
        where: { id: partnershipAircraft.id },
        select: { partnershipId: true },
      });
      if (!dbAircraft) {
        throw new Error("Aereo non trovato.");
      }
      const [adminMember, pilotMember] = await Promise.all([
        prisma.partnershipMember.findFirst({
          where: { partnershipId: dbAircraft.partnershipId, userId: user.id, role: "ADMIN" },
          select: { id: true },
        }),
        prisma.partnershipMember.findFirst({
          where: { partnershipId: dbAircraft.partnershipId, userId: pilotUserIdRaw },
          select: { id: true },
        }),
      ]);
      if (!adminMember) {
        throw new Error("Solo un amministratore della società può registrare un volo per un altro socio.");
      }
      if (!pilotMember) {
        throw new Error("Il pilota scelto non è socio di questa società.");
      }
      ownerUserId = pilotUserIdRaw;
      createdById = user.id;
    }

    // Carburante: massimo specifico dell'aereo di società (serbatoio), calcolo costo e snapshot del prezzo.
    // Volo officina: solo con aereo di società; volo locale (arrivo = decollo, niente tappe né rifornimento in rotta).
    const isWorkshop = parsed.isWorkshop && !!partnershipAircraft;
    // Volo officina: niente tracce GPX.
    const gpxFiles = isWorkshop ? [] : uploadedGpxFiles;
    // Validazione prima di ogni scrittura: un GPX non valido non deve far fallire la transazione a metà.
    for (const f of gpxFiles) {
      const gpxError = await validateGpxFile(f);
      if (gpxError) throw new Error(gpxError);
    }
    const flightPlaces = isWorkshop
      ? {
          arrivalPlace: parsed.takeoffPlace,
          intermediatePlaces: null,
          overflightPlaces: null,
          intermediateTimes: null,
        }
      : {
          arrivalPlace: parsed.arrivalPlace,
          intermediatePlaces: parsed.intermediatePlaces,
          overflightPlaces: parsed.overflightPlaces,
          intermediateTimes: parsed.intermediateTimes,
        };
    const fuelInput = {
      fuelStartLiters: parsed.fuelStartLiters,
      fuelEnRouteLiters: isWorkshop ? null : parsed.fuelEnRouteLiters,
      fuelEndLiters: parsed.fuelEndLiters,
      // Litri nelle taniche dell'hangar: solo per aerei di società.
      fuelHangarLiters: partnershipAircraft ? parsed.fuelHangarLiters : null,
    };
    // Voli ACARS con più tratte: fuelEnRouteLiters è la somma di più tappe, il limite di serbatoio vale per il singolo rifornimento
    // (già controllato in ACARS): si salta solo quel controllo, partenza/arrivo/hangar restano validati.
    if (partnershipAircraft) {
      validateFuelLimits(partnershipAircraft, acarsSaved.legs.length > 0 ? { ...fuelInput, fuelEnRouteLiters: null } : fuelInput);
    }
    const hasRealFuel = !!partnershipAircraft && realBurnLiters(fuelInput) !== null;

    // Rifornimento in rotta come transazione della società: solo cassa comune disattivata, volo passato, litri > 0.
    const fuelExpenseEligible = isFuelExpenseEligible({
      isWorkshop,
      isCompanyAircraft: !!partnershipAircraft,
      disableSharedFund: !!partnershipAircraft?.disableSharedFund,
      isDraft: parsed.isDraft,
      enRouteLiters: fuelInput.fuelEnRouteLiters,
    });
    let fuelExpenseAmount: number | null = null;
    if (fuelExpenseEligible && formData.get("addFuelExpense") === "on") {
      fuelExpenseAmount = parseNonNegative(formData.get("fuelExpenseAmount"), "Prezzo pagato", {
        max: 100000,
        decimals: 2,
      });
      if (fuelExpenseAmount === null || !(fuelExpenseAmount > 0)) {
        throw new Error("Prezzo pagato: inserisci un importo maggiore di zero.");
      }
    }

    async function syncFuelExpense(tx: Prisma.TransactionClient, flightId: string, ownerUserId: string) {
      if (fuelExpenseAmount !== null && partnershipAircraft) {
        const data = {
          partnershipId: partnershipAircraft.partnershipId,
          userId: ownerUserId,
          recipientId: null,
          amount: fuelExpenseAmount,
          type: "MEMBER_EXPENSE_HOURS",
          description: fuelExpenseDescription({
            date: parsed.date,
            // Con dati ACARS i litri a pagamento (esterni) sono noti con precisione; senza, il campo del form.
            liters: ownRefuelLiters(acarsSaved) > 0 ? ownRefuelLiters(acarsSaved) : fuelInput.fuelEnRouteLiters ?? 0,
            registration: parsed.aircraftRegistration,
          }),
          date: parsed.date,
        };
        await tx.partnershipTransaction.upsert({
          where: { flightId },
          create: { ...data, flightId },
          update: data,
        });
      } else {
        await tx.partnershipTransaction.deleteMany({ where: { flightId } });
      }
    }

    function companyCosts(fuelPriceApplied: number | null) {
      return computeCompanyCosts({
        isWorkshop,
        aircraft: partnershipAircraft,
        hasRealFuel,
        fuelPriceApplied,
        fuel: fuelInput,
        durationMinutes: parsed.durationMinutes,
        instructorCost: parsed.instructorCost,
        formRentalCost: parsed.rentalCost,
        formTotalCost: parsed.totalCost,
      });
    }

    async function upsertBooking(
      tx: Prisma.TransactionClient,
      aircraft: { id: string; partnershipId: string },
      ownerUserId: string
    ) {
      if (!bookingStartRaw || !bookingEndRaw) {
        throw new Error("Gli orari della prenotazione sono obbligatori.");
      }

      const startDateTime = parseRomeDateTime(bookingStartRaw);
      const endDateTime = parseRomeDateTime(bookingEndRaw);

      if (!startDateTime || !endDateTime || Number.isNaN(startDateTime.getTime()) || Number.isNaN(endDateTime.getTime())) {
        throw new Error("Orari prenotazione non validi.");
      }

      if (startDateTime >= endDateTime) {
        throw new Error("L'inizio della prenotazione deve precedere la fine.");
      }

      const overlapping = await tx.partnershipBooking.findFirst({
        where: {
          aircraftId: aircraft.id,
          ...(bookingId ? { id: { not: bookingId } } : {}),
          startTime: { lt: endDateTime },
          endTime: { gt: startDateTime },
        },
        include: { user: true },
      });

      if (overlapping) {
        const occupantName = overlapping.user.fullName || overlapping.user.email;
        throw new Error(`L'aereo è già prenotato da ${occupantName} nel periodo selezionato.`);
      }

      if (bookingId) {
        return tx.partnershipBooking.update({
          where: { id: bookingId },
          data: {
            aircraftId: aircraft.id,
            startTime: startDateTime,
            endTime: endDateTime,
            notes: parsed.notes,
          },
        });
      }

      return tx.partnershipBooking.create({
        data: {
          partnershipId: aircraft.partnershipId,
          userId: ownerUserId,
          aircraftId: aircraft.id,
          startTime: startDateTime,
          endTime: endDateTime,
          notes: parsed.notes,
        },
      });
    }

    if (props.mode === "create") {
      if (partnershipAircraft) {
        partnershipId = partnershipAircraft.partnershipId;
      }

      const createFuelPrice = partnershipAircraft
        ? resolveFuelPriceSnapshot({ fuel: fuelInput, currentPrice: partnershipAircraft.fuelPricePerLiter })
        : null;
      const createCosts = companyCosts(createFuelPrice);

      await prisma.$transaction(async (tx) => {
        // If it's a partnership flight, the movement amount only subtracts the instructor cost (if any)
        const movementAmount = partnershipAircraft ? -(parsed.instructorCost || 0) : parsed.movementAmount;

        let resolvedBookingId: string | null = bookingId;
        if (addBookingChecked && partnershipAircraft) {
          const booking = await upsertBooking(tx, partnershipAircraft, ownerUserId);
          resolvedBookingId = booking.id;
        }

        const movement = await tx.movement.create({
          data: {
            userId: ownerUserId,
            createdById,
            type: MovementType.FLIGHT,
            date: parsed.date,
            isDraft: parsed.isDraft,
            amount: movementAmount,
            notes: parsed.notes,
          },
        });

        const flight = await tx.flight.create({
          data: {
            movementId: movement.id,
            aircraftRegistration: parsed.aircraftRegistration,
            aircraftType: parsed.aircraftType,
            takeoffPlace: parsed.takeoffPlace,
            arrivalPlace: flightPlaces.arrivalPlace,
            intermediatePlaces: flightPlaces.intermediatePlaces,
            overflightPlaces: flightPlaces.overflightPlaces,
            intermediateTimes: flightPlaces.intermediateTimes,
            engineOn: parsed.engineOn,
            engineOff: parsed.engineOff,
            takeoffAt: parsed.takeoffAt,
            landingAt: parsed.landingAt,
            inputMode: parsed.inputMode,
            durationMinutes: parsed.durationMinutes,
            hobbsStartMinutes: parsed.hobbsStartMinutes,
            hobbsEndMinutes: parsed.hobbsEndMinutes,
            passengerName: parsed.passengerName,
            instructorName: parsed.instructorName,
            instructorMinutes: parsed.instructorMinutes,
            rentalRateApplied: parsed.rentalRateApplied,
            instructorRateApplied: parsed.instructorRateApplied,
            rentalCost: createCosts.rentalCost,
            instructorCost: parsed.instructorCost,
            totalCost: createCosts.totalCost,
            ...fuelInput,
            isWorkshop,
            fuelPriceApplied: createFuelPrice,
            partnershipAircraftId: partnershipAircraft ? partnershipAircraft.id : null,
            bookingId: resolvedBookingId,
          },
        });

        await syncFuelExpense(tx, flight.id, ownerUserId);

        await saveGpxFiles(tx, flight.id, gpxFiles);

        // Collega il volo «Prossimamente», solo se è dell'utente e il volo è suo.
        if (props.mode === "create" && props.flightIdeaId && ownerUserId === user.id) {
          await tx.flightIdea.updateMany({
            where: { id: props.flightIdeaId, userId: user.id, movementId: null },
            data: { movementId: movement.id },
          });
        }
      });
    } else {
      const movementId = String(formData.get("movementId") ?? "");

      const dbMovement = await prisma.movement.findUnique({
        where: {
          id: movementId,
        },
        include: {
          flight: true,
        },
      });

      if (!dbMovement || dbMovement.type !== MovementType.FLIGHT || !dbMovement.flight) {
        throw new Error("Movimento non trovato.");
      }

      let isAuthorized = dbMovement.userId === user.id;
      if (!isAuthorized && dbMovement.flight.partnershipAircraftId) {
        const aircraft = await prisma.partnershipAircraft.findUnique({
          where: { id: dbMovement.flight.partnershipAircraftId },
          include: {
            partnership: {
              include: {
                members: true
              }
            }
          }
        });
        if (aircraft) {
          const member = aircraft.partnership.members.find(mem => mem.userId === user.id);
          if (member && member.role === "ADMIN") {
            isAuthorized = true;
            partnershipId = aircraft.partnershipId;
          }
        }
      }

      if (!isAuthorized) {
        throw new Error("Non autorizzato a modificare questo volo.");
      }

      if (dbMovement.flight.partnershipAircraftId && !partnershipId) {
        const aircraft = await prisma.partnershipAircraft.findUnique({
          where: { id: dbMovement.flight.partnershipAircraftId },
          select: { partnershipId: true }
        });
        if (aircraft) {
          partnershipId = aircraft.partnershipId;
        }
      }

      // Snapshot del prezzo: mantenuto se i dati reali restano (stesso aereo), azzerato se spariscono.
      const editFuelPrice = partnershipAircraft
        ? resolveFuelPriceSnapshot({
            fuel: fuelInput,
            currentPrice: partnershipAircraft.fuelPricePerLiter,
            existingSnapshot: dbMovement.flight.fuelPriceApplied,
            sameAircraftAsBefore: dbMovement.flight.partnershipAircraftId === partnershipAircraft.id,
          })
        : null;
      const editCosts = companyCosts(editFuelPrice);

      await prisma.$transaction(async (tx) => {
        const movementAmount = partnershipAircraft ? -(parsed.instructorCost || 0) : parsed.movementAmount;

        let resolvedBookingId: string | null = bookingId;
        if (addBookingChecked && partnershipAircraft) {
          const booking = await upsertBooking(tx, partnershipAircraft, dbMovement.userId);
          resolvedBookingId = booking.id;
        }

        await syncFuelExpense(tx, dbMovement.flight!.id, dbMovement.userId);

        await tx.flight.update({
          where: {
            movementId: dbMovement.id,
          },
          data: {
            aircraftRegistration: parsed.aircraftRegistration,
            aircraftType: parsed.aircraftType,
            takeoffPlace: parsed.takeoffPlace,
            arrivalPlace: flightPlaces.arrivalPlace,
            intermediatePlaces: flightPlaces.intermediatePlaces,
            overflightPlaces: flightPlaces.overflightPlaces,
            intermediateTimes: flightPlaces.intermediateTimes,
            engineOn: parsed.engineOn,
            engineOff: parsed.engineOff,
            takeoffAt: parsed.takeoffAt,
            landingAt: parsed.landingAt,
            inputMode: parsed.inputMode,
            durationMinutes: parsed.durationMinutes,
            hobbsStartMinutes: parsed.hobbsStartMinutes,
            hobbsEndMinutes: parsed.hobbsEndMinutes,
            passengerName: parsed.passengerName,
            instructorName: parsed.instructorName,
            instructorMinutes: parsed.instructorMinutes,
            rentalRateApplied: parsed.rentalRateApplied,
            instructorRateApplied: parsed.instructorRateApplied,
            rentalCost: editCosts.rentalCost,
            instructorCost: parsed.instructorCost,
            totalCost: editCosts.totalCost,
            ...fuelInput,
            isWorkshop,
            fuelPriceApplied: editFuelPrice,
            partnershipAircraftId: partnershipAircraft ? partnershipAircraft.id : null,
            bookingId: resolvedBookingId,
          },
        });

        await tx.movement.update({
          where: { id: dbMovement.id },
          data: {
            date: parsed.date,
            isDraft: parsed.isDraft,
            amount: movementAmount,
            notes: parsed.notes,
          },
        });

        await saveGpxFiles(tx, dbMovement.flight!.id, gpxFiles);
      });
    }

    revalidatePath("/logbook");

    if (backTo) {
      redirect(backTo as any);
    } else if (ownerUserId !== user.id && partnershipId) {
      redirect(`/societa/${partnershipId}` as any);
    } else {
      redirect("/logbook");
    }
  }

  const lastFlightMovement = movements
    .filter((m) => m.type === "FLIGHT" && m.flight)
    .sort((a, b) => b.date.getTime() - a.date.getTime())[0];

  const initialRegistration = lastFlightMovement?.flight?.aircraftRegistration ?? "I-4150";
  const matchedRental = rentalAircrafts.find(a => a.registration === initialRegistration);
  const initialRentalRate = matchedRental ? Number(matchedRental.hourlyCost) : Number(settings?.rentalRatePerHour ?? 150);

  let title = "Nuovo volo";
  let subtitle =
    "Durata da orametro o inserimento manuale; costo calcolato automaticamente.";
  let initialValues: Partial<FlightFormValues> | undefined = {
    rentalRateApplied: String(initialRentalRate),
    instructorRateApplied: String(Number(settings?.instructorRatePerHour ?? 80)),
    takeoffPlace: settings?.defaultBase ?? "",
    isDraft: (props.mode === "create" && props.prefillIsDraft) || (movementToEdit?.isDraft ?? false),
    inputMode: "HOBBS",
    aircraftRegistration: initialRegistration,
    aircraftType: matchedRental ? matchedRental.type : (lastFlightMovement?.flight?.aircraftType ?? "P92"),
    date: (props.mode === "create" && props.prefillDate) ? props.prefillDate : undefined,
    notes: (props.mode === "create" && props.prefillNotes) ? props.prefillNotes : "",
  };
  let movementId: string | undefined = undefined;

  if (props.mode === "create" && booking) {
    title = "Registra volo da prenotazione";
    subtitle = "Completa la registrazione del volo effettuato con l'aereo della società.";
    
    const durationMinutes = Math.round((booking.endTime.getTime() - booking.startTime.getTime()) / 60000);
    const manualPrefill = splitMinutes(durationMinutes);
    
    const hourlyFuelCost = Number(booking.aircraft.hourlyFuelCost);
    const hourlyMaintCost = Number(booking.aircraft.hourlyMaintCost);
    const hourlyEngineFund = Number(booking.aircraft.hourlyEngineFund);
    const totalHourlyCost = hourlyFuelCost + hourlyMaintCost + hourlyEngineFund;

    initialValues = {
      date: formatDateTimeInput(booking.startTime),
      aircraftRegistration: booking.aircraft.registration,
      aircraftType: booking.aircraft.type,
      takeoffPlace: settings?.defaultBase ?? "",
      isDraft: booking.startTime > new Date(),
      inputMode: "MANUAL",
      manualHours: String(manualPrefill.hours),
      manualMinutes: String(manualPrefill.minutes),
      rentalRateApplied: String(totalHourlyCost),
      instructorRateApplied: String(Number(settings?.instructorRatePerHour ?? 80)),
      notes: booking.notes ? `Prenotazione: ${booking.notes}` : "Volo societario prenotato",
    };
  }

  if (props.mode === "create" && flightIdea && !booking) {
    title = props.editIdea ? "Modifica volo in Prossimamente" : "Programma volo";
    subtitle = props.editIdea
      ? "Togli la spunta «Prossimamente» per programmarlo."
      : "Dati precompilati da «Prossimamente»: scegli giorno e ora, controlla e salva.";

    initialValues = { ...initialValues, isDraft: true, ...ideaFormValues(flightIdea) };

    const companyAircraft = partnershipAircrafts.find(
      (a) => a.registration === initialValues!.aircraftRegistration || a.id === flightIdea.partnershipAircraftId
    );
    if (companyAircraft) {
      initialValues.aircraftRegistration = companyAircraft.registration;
      initialValues.aircraftType = companyAircraft.type;
    } else {
      const rental = rentalAircrafts.find((a) => a.registration === initialValues!.aircraftRegistration);
      if (rental) initialValues.rentalRateApplied = String(rental.hourlyCost);
    }
  }

  if (props.mode === "edit" && movementToEdit?.flight) {
    title = "Modifica volo";
    subtitle = "Stesso form del nuovo volo, con dati precompilati.";
    movementId = movementToEdit.id;
    const defaultWarmupMinutes = defaultWarmupMinutesForDate(
      movementToEdit.date
    );

    initialValues = buildFlightInitialValues({
      movementDate: movementToEdit.date,
      notes: movementToEdit.notes,
      isDraft: movementToEdit.isDraft,
      flight: {
        inputMode: movementToEdit.flight.inputMode,
        aircraftRegistration: movementToEdit.flight.aircraftRegistration,
        aircraftType: movementToEdit.flight.aircraftType,
        takeoffPlace: movementToEdit.flight.takeoffPlace,
        arrivalPlace: movementToEdit.flight.arrivalPlace,
        intermediatePlaces: movementToEdit.flight.intermediatePlaces,
        overflightPlaces: movementToEdit.flight.overflightPlaces,
        intermediateTimes: movementToEdit.flight.intermediateTimes,
        engineOn: movementToEdit.flight.engineOn,
        engineOff: movementToEdit.flight.engineOff,
        takeoffAt: movementToEdit.flight.takeoffAt,
        landingAt: movementToEdit.flight.landingAt,
        passengerName: movementToEdit.flight.passengerName,
        instructorName: movementToEdit.flight.instructorName,
        instructorMinutes: movementToEdit.flight.instructorMinutes,
        warmupMinutes: movementToEdit.isDraft ? defaultWarmupMinutes : 0,
        durationMinutes:
          movementToEdit.flight.durationMinutes -
          (movementToEdit.isDraft ? defaultWarmupMinutes : 0),
        hobbsStartMinutes: movementToEdit.flight.hobbsStartMinutes,
        hobbsEndMinutes: movementToEdit.flight.hobbsEndMinutes,
        rentalRateApplied: Number(movementToEdit.flight.rentalRateApplied),
        instructorRateApplied: Number(movementToEdit.flight.instructorRateApplied),
        fuelStartLiters: movementToEdit.flight.fuelStartLiters,
        fuelEnRouteLiters: movementToEdit.flight.fuelEnRouteLiters,
        fuelEndLiters: movementToEdit.flight.fuelEndLiters,
        fuelHangarLiters: movementToEdit.flight.fuelHangarLiters,
      },
    });
  }

  // Volo ancora in bozza con dati ACARS non confermati (carburante, orametro): la bozza non li conserva,
  // la sessione sì. Si precompilano solo i campi ancora vuoti; salvando dal logbook entrano nel volo.
  let acarsPrefilled = false;
  const acars = props.mode === "edit" && movementToEdit?.isDraft ? movementToEdit.flight?.acarsSession : null;
  if (acars && initialValues) {
    const fill = (key: keyof FlightFormValues, value: number | null | undefined) => {
      if (value !== null && value !== undefined && !initialValues![key]) {
        (initialValues as Record<string, unknown>)[key] = String(value);
        acarsPrefilled = true;
      }
    };
    // Più tratte: partenza della PRIMA tratta, rifornimenti totali (esterni + tappe), arrivo dell'ultima (corrente).
    const acarsData = acarsDataFromSession(acars);
    const multiLeg = acarsData.legs.length > 0;
    fill("fuelStartLiters", multiLeg ? acarsData.legs[0].fuelStartLiters : acars.fuelStartLiters);
    fill("fuelEndLiters", acars.fuelEndLiters);
    fill("fuelEnRouteLiters", multiLeg ? flightEnRouteLiters(acarsData) : acars.enRouteLiters);
    fill("fuelHangarLiters", acars.fuelHangarEndLiters);
    if (acars.hobbsStartMinutes !== null || acars.hobbsEndMinutes !== null) {
      const hobbsFill: Partial<FlightFormValues> = { inputMode: "HOBBS" };
      if (acars.hobbsStartMinutes !== null) {
        const hs = splitMinutes(acars.hobbsStartMinutes);
        hobbsFill.hobbsStartHours = String(hs.hours);
        hobbsFill.hobbsStartMinutes = String(hs.minutes);
      }
      if (acars.hobbsEndMinutes !== null) {
        const he = splitMinutes(acars.hobbsEndMinutes);
        hobbsFill.hobbsEndHours = String(he.hours);
        hobbsFill.hobbsEndMinutes = String(he.minutes);
      }
      initialValues = { ...initialValues, ...hobbsFill };
      acarsPrefilled = true;
    }
  }

  const activeBooking = booking ?? linkedBooking;

  // «Prossimamente (senza data)»: volo nuovo senza prenotazione, idea aperta o propria bozza.
  const ideaAllowed =
    props.mode === "create"
      ? !booking
      : !!movementToEdit && ideaBlockReason(user.id, movementToEdit) === null;
  // Bozza nata da «Prossimamente»: togliendo la data tornano le sue preferenze.
  const savedIdea =
    ideaAllowed && movementToEdit
      ? await prisma.flightIdea.findFirst({ where: { movementId: movementToEdit.id, userId: user.id } })
      : flightIdea;
  const ideaOption = ideaAllowed
    ? {
        action: saveFlightIdea,
        ideaId: flightIdea?.id,
        checked: props.mode === "create" && !!props.editIdea && !!flightIdea,
        dateToChoose: props.mode === "create" && !!flightIdea && !props.prefillDate,
        weekdays: (savedIdea?.weekdays ?? "6,7").split(",").map(Number),
        dayPart: savedIdea?.dayPart ?? "ANY",
        stopMinutes: String(savedIdea?.stopMinutes ?? 60),
        validUntil: savedIdea?.validUntil ? formatDateInput(savedIdea.validUntil) : "",
      }
    : undefined;

  const existingFuelTransaction =
    props.mode === "edit" && movementToEdit?.flight
      ? await prisma.partnershipTransaction.findUnique({
          where: { flightId: movementToEdit.flight.id },
          select: { amount: true },
        })
      : null;

  return (
    <AppShell title={title} subtitle={acarsPrefilled ? `${subtitle} Dati precompilati da ACARS.` : subtitle}>
      <FlightForm
        mode={props.mode}
        action={saveFlight}
        ideaOption={ideaOption}
        movementId={movementId}
        bookingId={activeBooking?.id}
        bookingWindow={
          activeBooking
            ? {
                startTime: formatDateTimeInput(activeBooking.startTime),
                endTime: formatDateTimeInput(activeBooking.endTime),
              }
            : undefined
        }
        currentBalance={currentBalance}
        totalFlightMinutes={totalFlightMinutes}
        dateBipoExam={settings?.dateBipoExam ?? null}
        initialValues={initialValues}
        partnershipAircrafts={partnershipAircrafts}
        pilotOptions={pilotOptions}
        currentUserId={user.id}
        existingFuelExpense={existingFuelTransaction ? Number(existingFuelTransaction.amount) : null}
        existingFuelPrice={movementToEdit?.flight?.fuelPriceApplied ?? null}
        rentalAircrafts={rentalAircrafts}
        visitedPlaces={visitedPlaces}
        backTo={props.backTo}
        existingGpxFiles={movementToEdit?.flight?.gpxFiles ?? []}
        canDeleteGpx={movementToEdit ? movementToEdit.userId === user.id : false}
      />
    </AppShell>
  );
}
