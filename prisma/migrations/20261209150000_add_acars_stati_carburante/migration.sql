-- AlterTable
ALTER TABLE "Flight" ADD COLUMN "takeoffAt" DATETIME;

-- AlterTable
ALTER TABLE "Flight" ADD COLUMN "landingAt" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "startedAt" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "engineOn" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "takeoffAt" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "landingAt" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "engineOff" DATETIME;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "hobbsStartMinutes" INTEGER;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "hobbsEndMinutes" INTEGER;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "fuelStartLiters" REAL;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "fuelEndLiters" REAL;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "fuelHangarStartLiters" REAL;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "fuelHangarEndLiters" REAL;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "enRouteLiters" REAL;

-- AlterTable
ALTER TABLE "AcarsSession" ADD COLUMN "enRoutePricePaid" REAL;
