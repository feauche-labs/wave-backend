-- Wave: журнал действий (кто, что и когда менял). Хранится 90 дней.
-- CreateTable
CREATE TABLE "wave_audit_log" (
    "id" BIGSERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" TEXT NOT NULL,
    "actor_name" TEXT,
    "actor_uuid" TEXT,
    "action" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "target" TEXT,
    "ip" TEXT,
    "status" INTEGER NOT NULL,
    "duration_ms" INTEGER NOT NULL,

    CONSTRAINT "wave_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "wave_audit_log_created_at_idx" ON "wave_audit_log"("created_at");
