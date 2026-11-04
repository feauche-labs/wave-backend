-- Wave: проверки доступности адресов нод через Check-Host (30 дней).
-- CreateTable
CREATE TABLE "wave_node_checks" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "node_uuid" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "confirmed" BOOLEAN NOT NULL DEFAULT false,
    "ports" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_node_checks_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE INDEX "wave_node_checks_node_uuid_created_at_idx" ON "wave_node_checks"("node_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_node_checks_created_at_idx" ON "wave_node_checks"("created_at");
