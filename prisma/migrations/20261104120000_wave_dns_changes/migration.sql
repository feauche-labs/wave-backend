-- Wave: история замен адресов в DNS-записях (90 дней).
-- CreateTable
CREATE TABLE "wave_dns_changes" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "record_type" TEXT NOT NULL,
    "from_address" TEXT NOT NULL,
    "to_address" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "custom" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL,
    "node_name" TEXT,
    "error" TEXT,
    "actor" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_dns_changes_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE INDEX "wave_dns_changes_created_at_idx" ON "wave_dns_changes"("created_at");
