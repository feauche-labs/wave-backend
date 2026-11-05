-- Wave: BS Checker — проверки из панели (180 дней), изменения выходов точек и история точек (90 дней).
-- CreateTable
CREATE TABLE "wave_bs_runs" (
    "id" UUID NOT NULL,
    "account" TEXT NOT NULL,
    "node_uuid" UUID,
    "node_name" TEXT,
    "target" TEXT NOT NULL,
    "sni_host" TEXT,
    "operators" JSONB NOT NULL DEFAULT '[]',
    "body" JSONB NOT NULL,
    "estimated" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "cost" INTEGER,
    "refunded" INTEGER,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "rows" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_bs_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wave_bs_changes" (
    "id" UUID NOT NULL,
    "account" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "point_id" TEXT NOT NULL,
    "point_name" TEXT,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "balancing" TEXT,
    "health_check" TEXT,
    "status" TEXT NOT NULL,
    "result" JSONB,
    "verified" TEXT,
    "actor" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_bs_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wave_bs_point_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "account" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "point_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "actor" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_bs_point_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "wave_bs_runs_account_created_at_idx" ON "wave_bs_runs"("account", "created_at");

-- CreateIndex
CREATE INDEX "wave_bs_runs_status_updated_at_idx" ON "wave_bs_runs"("status", "updated_at");

-- CreateIndex
CREATE INDEX "wave_bs_runs_node_uuid_created_at_idx" ON "wave_bs_runs"("node_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_bs_changes_kind_point_id_created_at_idx" ON "wave_bs_changes"("kind", "point_id", "created_at");

-- CreateIndex
CREATE INDEX "wave_bs_changes_created_at_idx" ON "wave_bs_changes"("created_at");

-- CreateIndex
CREATE INDEX "wave_bs_point_events_kind_point_id_created_at_idx" ON "wave_bs_point_events"("kind", "point_id", "created_at");

-- CreateIndex
CREATE INDEX "wave_bs_point_events_created_at_idx" ON "wave_bs_point_events"("created_at");
