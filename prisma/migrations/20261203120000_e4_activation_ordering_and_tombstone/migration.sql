-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "callerRevision" INTEGER;

-- CreateTable
CREATE TABLE "CancelledExternalRef" (
    "externalRef" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CancelledExternalRef_pkey" PRIMARY KEY ("externalRef")
);

