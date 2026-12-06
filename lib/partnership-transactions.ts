import { prisma } from "@/lib/prisma";

/**
 * Registra una spesa anticipata da un socio per la società (MEMBER_EXPENSE).
 * Condivisa tra Società → Spese e il form Pagamenti della homepage.
 * Il socio è sempre riverificato sul server.
 */
export async function createMemberExpense(args: {
  partnershipId: string;
  userId: string;
  amount: number;
  description: string;
  date: Date;
}) {
  const description = args.description.trim();
  if (!Number.isFinite(args.amount) || args.amount <= 0) {
    throw new Error("L'importo deve essere maggiore di zero.");
  }
  if (!description) {
    throw new Error("Le note sono obbligatorie.");
  }

  const member = await prisma.partnershipMember.findUnique({
    where: {
      partnershipId_userId: { partnershipId: args.partnershipId, userId: args.userId },
    },
    select: { id: true },
  });
  if (!member) {
    throw new Error("Non fai parte di questa società.");
  }

  return prisma.partnershipTransaction.create({
    data: {
      partnershipId: args.partnershipId,
      userId: args.userId,
      recipientId: null,
      amount: args.amount,
      type: "MEMBER_EXPENSE",
      description,
      date: args.date,
    },
  });
}
