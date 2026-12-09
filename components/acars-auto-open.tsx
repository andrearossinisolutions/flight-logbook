"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Apre l'ACARS in automatico solo su dispositivi touch (telefono e iPad, anche in modalità desktop di Safari). */
export function AcarsAutoOpen({ movementId }: { movementId: string }) {
  const router = useRouter();
  useEffect(() => {
    const touch = navigator.maxTouchPoints > 1 && window.matchMedia("(pointer: coarse)").matches;
    if (touch) router.replace(`/acars/${movementId}`);
  }, [movementId, router]);
  return null;
}
