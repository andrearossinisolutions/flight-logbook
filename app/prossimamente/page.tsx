import { redirect } from "next/navigation";
import type { Route } from "next";

// I voli «Prossimamente» vivono nel logbook; l'indirizzo resta per le mail già inviate.
export default function ProssimamentePage() {
  redirect("/logbook?filter=prossimamente" as Route);
}
