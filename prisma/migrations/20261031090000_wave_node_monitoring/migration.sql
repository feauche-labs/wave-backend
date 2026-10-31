-- Wave: события по нодам (мониторинг) и поминутные замеры нод (30 дней).
-- CreateTable
CREATE TABLE "wave_node_incidents" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "node_uuid" UUID,
    "node_name" TEXT,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "details" JSONB NOT NULL DEFAULT '{}',
    "timeline" JSONB NOT NULL DEFAULT '[]',
    "group_key" TEXT,
    "group_name" TEXT,
    "wave_uuid" UUID,
    "telegram" JSONB,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,

    CONSTRAINT "wave_node_incidents_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_node_metrics" (
    "node_uuid" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "up" BOOLEAN NOT NULL,
    "online" INTEGER NOT NULL DEFAULT 0,
    "load1" DOUBLE PRECISION,
    "cpus" INTEGER,
    "mem_used" BIGINT,
    "mem_total" BIGINT,
    "rx_bps" BIGINT,
    "tx_bps" BIGINT,
    "maintenance" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "wave_node_metrics_pkey" PRIMARY KEY ("node_uuid","at")
);

-- CreateIndex
CREATE INDEX "wave_node_incidents_status_idx" ON "wave_node_incidents"("status");

-- CreateIndex
CREATE INDEX "wave_node_incidents_node_uuid_opened_at_idx" ON "wave_node_incidents"("node_uuid", "opened_at");

-- CreateIndex
CREATE INDEX "wave_node_incidents_opened_at_idx" ON "wave_node_incidents"("opened_at");

-- CreateIndex
CREATE INDEX "wave_node_incidents_wave_uuid_idx" ON "wave_node_incidents"("wave_uuid");

-- CreateIndex
CREATE INDEX "wave_node_metrics_at_idx" ON "wave_node_metrics"("at");
