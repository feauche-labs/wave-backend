-- Wave: сценарии — попытки по событиям нод (90 дней) и учёт изменённых хостов.
-- CreateTable
CREATE TABLE "wave_scenario_runs" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "incident_uuid" UUID NOT NULL,
    "node_uuid" UUID NOT NULL,
    "node_name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "rule" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'guard',
    "outcome" TEXT,
    "steps" JSONB NOT NULL DEFAULT '[]',
    "due_at" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dpi_check_id" TEXT,
    "restore" TEXT NOT NULL DEFAULT 'none',
    "restored_at" TIMESTAMP(3),
    "restored_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "wave_scenario_runs_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_scenario_holds" (
    "host_uuid" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "node_uuid" UUID NOT NULL,
    "host_name" TEXT NOT NULL,
    "before" TEXT NOT NULL,
    "after" TEXT NOT NULL,
    "runs" UUID[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_scenario_holds_pkey" PRIMARY KEY ("host_uuid","field")
);

-- CreateIndex
CREATE INDEX "wave_scenario_runs_status_due_at_idx" ON "wave_scenario_runs"("status", "due_at");

-- CreateIndex
CREATE INDEX "wave_scenario_runs_restore_idx" ON "wave_scenario_runs"("restore");

-- CreateIndex
CREATE INDEX "wave_scenario_runs_node_uuid_created_at_idx" ON "wave_scenario_runs"("node_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_scenario_runs_created_at_idx" ON "wave_scenario_runs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "wave_scenario_runs_incident_uuid_kind_key" ON "wave_scenario_runs"("incident_uuid", "kind");

-- CreateIndex
CREATE INDEX "wave_scenario_holds_node_uuid_idx" ON "wave_scenario_holds"("node_uuid");

