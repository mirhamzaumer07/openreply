-- Section E2 — Content Portal integration. Purely additive: two new enums, one
-- new value appended to an existing enum, and nine new nullable/defaulted
-- columns on "Automation". No existing column, table, row, or index is
-- altered or dropped. Every pre-existing Automation row gets
-- integrationSource='MANUAL', integrationStatus=NULL, configVersion=0,
-- activationAttempts=0 — i.e. exactly the shape that marks it untouched by
-- (and invisible to) the new external API. NOT APPLIED — for review only.

-- CreateEnum
CREATE TYPE "IntegrationSource" AS ENUM ('MANUAL', 'CONTENT_PORTAL');

-- CreateEnum
CREATE TYPE "IntegrationStatus" AS ENUM ('PREPARED', 'ACTIVATING', 'ACTIVE', 'FAILED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "OperationalEventSource" ADD VALUE 'SCHEDULER';

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "integrationSource" "IntegrationSource" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "externalRef" TEXT,
ADD COLUMN     "integrationStatus" "IntegrationStatus",
ADD COLUMN     "configVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "activationError" TEXT,
ADD COLUMN     "activationAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastActivationAttemptAt" TIMESTAMP(3),
ADD COLUMN     "publicationTimestamp" TIMESTAMP(3),
ADD COLUMN     "activatedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Automation_externalRef_key" ON "Automation"("externalRef");
