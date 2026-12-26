-- CreateTable
CREATE TABLE "FlightIdea" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "title" TEXT,
    "takeoffPlace" TEXT NOT NULL,
    "arrivalPlace" TEXT NOT NULL,
    "intermediatePlaces" TEXT,
    "pointsJson" TEXT NOT NULL,
    "outboundMinutes" INTEGER NOT NULL,
    "returnMinutes" INTEGER NOT NULL DEFAULT 0,
    "stopMinutes" INTEGER NOT NULL DEFAULT 60,
    "weekdays" TEXT NOT NULL DEFAULT '6,7',
    "dayPart" TEXT NOT NULL DEFAULT 'ANY',
    "partnershipAircraftId" TEXT,
    "notes" TEXT,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "validUntil" DATETIME,
    "lastEvaluatedAt" DATETIME,
    "lastNotifiedAt" DATETIME,
    "movementId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FlightIdea_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FlightIdea_partnershipAircraftId_fkey" FOREIGN KEY ("partnershipAircraftId") REFERENCES "PartnershipAircraft" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "FlightIdea_movementId_fkey" FOREIGN KEY ("movementId") REFERENCES "Movement" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "FlightIdea_movementId_key" ON "FlightIdea"("movementId");

-- CreateIndex
CREATE INDEX "FlightIdea_userId_idx" ON "FlightIdea"("userId");
