-- Wave: свои домены — сроки сертификатов и регистрации, история (180 дней).
-- CreateTable
CREATE TABLE "wave_domains" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 443,
    "server_address" TEXT,
    "zone" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "front" JSONB,
    "server" JSONB,
    "checked_at" TIMESTAMP(3),
    "fail_streak" INTEGER NOT NULL DEFAULT 0,
    "notified" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_domains_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_domain_zones" (
    "zone" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3),
    "registrar" TEXT,
    "source" TEXT NOT NULL DEFAULT 'none',
    "checked_at" TIMESTAMP(3),
    "notified" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "wave_domain_zones_pkey" PRIMARY KEY ("zone")
);

-- CreateTable
CREATE TABLE "wave_domain_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_uuid" UUID,
    "zone" TEXT,
    "kind" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_domain_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "wave_domains_zone_idx" ON "wave_domains"("zone");

-- CreateIndex
CREATE UNIQUE INDEX "wave_domains_name_port_key" ON "wave_domains"("name", "port");

-- CreateIndex
CREATE INDEX "wave_domain_events_domain_uuid_created_at_idx" ON "wave_domain_events"("domain_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_domain_events_zone_created_at_idx" ON "wave_domain_events"("zone", "created_at");

-- CreateIndex
CREATE INDEX "wave_domain_events_created_at_idx" ON "wave_domain_events"("created_at");

