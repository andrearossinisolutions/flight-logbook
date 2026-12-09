"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Route } from "next";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/require-user";
import { createRefuelFromFormData } from "@/lib/refuel";

export async function createRefuel(formData: FormData) {
  const user = await requireUser();
  const { partnershipId } = await createRefuelFromFormData(user, formData);

  revalidatePath("/logbook");
  revalidatePath(`/societa/${partnershipId}`);
  redirect("/logbook" as Route);
}

export async function deleteRefuel(formData: FormData) {
  const user = await requireUser();
  const logId = String(formData.get("logId") ?? "").trim();
  if (!logId) throw new Error("Rifornimento mancante.");

  const log = await prisma.partnershipFuelLog.findUnique({ where: { id: logId } });
  if (!log) throw new Error("Rifornimento non trovato.");

  const membership = await prisma.partnershipMember.findUnique({
    where: {
      partnershipId_userId: { partnershipId: log.partnershipId, userId: user.id },
    },
  });
  if (!membership) throw new Error("Non fai parte della società di questo rifornimento.");

  const canDelete = log.userId === user.id || membership.role === "ADMIN";
  if (!canDelete) throw new Error("Puoi eliminare solo i rifornimenti registrati da te (o essere amministratore).");

  await prisma.partnershipFuelLog.delete({ where: { id: log.id } });

  revalidatePath("/logbook");
  revalidatePath(`/societa/${log.partnershipId}`);
}
