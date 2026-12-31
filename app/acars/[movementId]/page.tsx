import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/require-user";
import { prisma } from "@/lib/prisma";
import { AcarsPanel } from "@/components/acars-panel";
import { getHangarStatus, getOnboardStatus } from "@/lib/fuel-onboard";
import { suggestedHobbsStart } from "@/lib/last-hobbs";
import { acarsDataFromSession } from "@/lib/acars-states";

export const metadata: Metadata = {
  title: "ACARS",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function AcarsPage({ params }: { params: Promise<{ movementId: string }> }) {
  const { movementId } = await params;
  const user = await requireUser();

  const movement = await prisma.movement.findFirst({
    where: { id: movementId, userId: user.id, type: "FLIGHT", isDraft: true },
    include: {
      flight: {
        include: {
          acarsSession: true,
          partnershipAircraft: { include: { partnership: { select: { disableSharedFund: true } } } },
        },
      },
    },
  });
  if (!movement || !movement.flight) redirect("/logbook");

  const flight = movement.flight;
  const session = flight.acarsSession;
  // Riaperto a mano o in automatico: l'uscita ricordata non vale più.
  if (session?.dismissedAt) {
    await prisma.acarsSession.update({ where: { id: session.id }, data: { dismissedAt: null } });
  }
  const aircraft = flight.partnershipAircraft;
  const sameBase = (place: string | null) =>
    !!place && !!user.settings?.defaultBase && place.trim().toUpperCase() === user.settings.defaultBase.trim().toUpperCase();

  // Atterraggi previsti: tappe (escluse quelle di solo sorvolo) + destinazione.
  const placeList = (v: string | null) => (v ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const overflights = placeList(flight.overflightPlaces);
  const plannedLandings = placeList(flight.intermediatePlaces).filter((p) => !overflights.includes(p)).length + 1;

  const [onboard, hangar, hobbsSuggestion] = await Promise.all([
    aircraft ? getOnboardStatus(aircraft, aircraft.partnershipId) : Promise.resolve(null),
    aircraft ? getHangarStatus(aircraft.id, aircraft.partnershipId) : Promise.resolve(null),
    suggestedHobbsStart(flight.aircraftRegistration),
  ]);

  return (
    <AcarsPanel
      movementId={movement.id}
      registration={flight.aircraftRegistration}
      takeoffPlace={flight.takeoffPlace}
      arrivalPlace={flight.arrivalPlace}
      flightDateIso={movement.date.toISOString()}
      nextReportAtIso={session?.nextReportAt ? session.nextReportAt.toISOString() : null}
      lastContactAtIso={session?.lastContactAt ? session.lastContactAt.toISOString() : null}
      serverNowIso={new Date().toISOString()}
      initialData={acarsDataFromSession(session)}
      isCompany={!!aircraft}
      isWorkshop={flight.isWorkshop}
      tankCapacityLiters={aircraft?.tankCapacityLiters ?? null}
      hangarCapacityLiters={aircraft?.hangarCapacityLiters ?? null}
      priceNeeded={!!aircraft && aircraft.partnership.disableSharedFund && !flight.isWorkshop}
      instructorMinutes={flight.instructorMinutes}
      plannedLandings={plannedLandings}
      takeoffAtBase={sameBase(flight.takeoffPlace)}
      arrivalAtBase={sameBase(flight.arrivalPlace)}
      suggestedHobbsStartMinutes={hobbsSuggestion}
      initialOnboardLiters={onboard?.result.liters ?? null}
      initialHangarLiters={hangar?.liters ?? null}
    />
  );
}
