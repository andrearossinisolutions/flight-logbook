import { NextResponse } from "next/server";
import { getSessionFromCookie } from "@/lib/auth";
import { getLastHobbs } from "@/lib/last-hobbs";

export async function GET(request: Request) {
  const session = await getSessionFromCookie();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const registration = searchParams.get("registration");

  if (!registration) {
    return NextResponse.json({ error: "Registration is required" }, { status: 400 });
  }

  const lastFlight = await getLastHobbs(registration);

  if (!lastFlight) {
    return NextResponse.json({ lastFlight: null });
  }

  return NextResponse.json({
    lastFlight: {
      id: lastFlight.id,
      inputMode: lastFlight.inputMode,
      hobbsEndMinutes: lastFlight.hobbsEndMinutes,
    },
  });
}
