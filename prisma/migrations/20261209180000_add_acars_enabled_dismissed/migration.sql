-- AlterTable
ALTER TABLE "User" ADD COLUMN "acarsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "dismissedAt" DATETIME;
