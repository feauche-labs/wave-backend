-- Wave: проверки DPI Checker, запущенные из панели (180 дней).
-- CreateTable
CREATE TABLE "wave_dpi_checks" (
    "check_id" TEXT NOT NULL,
    "request_id" TEXT,
    "account" TEXT NOT NULL,
    "node_uuid" UUID,
    "node_name" TEXT,
    "mode" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "success" INTEGER,
    "total" INTEGER NOT NULL DEFAULT 0,
    "unknown" INTEGER NOT NULL DEFAULT 0,
    "cost" DOUBLE PRECISION,
    "results" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_dpi_checks_pkey" PRIMARY KEY ("check_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "wave_dpi_checks_request_id_key" ON "wave_dpi_checks"("request_id");

-- CreateIndex
CREATE INDEX "wave_dpi_checks_node_uuid_created_at_idx" ON "wave_dpi_checks"("node_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_dpi_checks_status_idx" ON "wave_dpi_checks"("status");

-- CreateIndex
CREATE INDEX "wave_dpi_checks_created_at_idx" ON "wave_dpi_checks"("created_at");
