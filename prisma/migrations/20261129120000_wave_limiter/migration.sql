-- Wave: Limiter — события встроенного ограничителя устройств (remnawave-limiter 5.1.0) и действия с подписками.
-- Настройки и зашифрованные доступы лежат в wave_settings (ключи limiter:*). Пользователь хранится номером
-- без внешнего ключа: удалённый пользователь не стирает историю, имя сохранено в строке.

-- CreateTable
CREATE TABLE "wave_limiter_events" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" BIGINT,
    "username" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "device_limit" INTEGER NOT NULL DEFAULT 0,
    "observed_count" INTEGER NOT NULL DEFAULT 0,
    "unique_ip_count" INTEGER,
    "connection_count" INTEGER,
    "violations_24h" INTEGER,
    "ips" JSONB NOT NULL DEFAULT '[]',
    "payload" JSONB NOT NULL DEFAULT '{}',
    "webhook_sha256" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_limiter_events_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_limiter_actions" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" BIGINT NOT NULL,
    "username" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "minutes" INTEGER NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "success" BOOLEAN NOT NULL,
    "message" TEXT,
    "request_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_limiter_actions_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE UNIQUE INDEX "wave_limiter_events_webhook_sha256_key" ON "wave_limiter_events"("webhook_sha256");
CREATE INDEX "wave_limiter_events_created_at_idx" ON "wave_limiter_events"("created_at");
CREATE INDEX "wave_limiter_events_user_id_created_at_idx" ON "wave_limiter_events"("user_id", "created_at");
CREATE INDEX "wave_limiter_events_event_type_created_at_idx" ON "wave_limiter_events"("event_type", "created_at");
CREATE UNIQUE INDEX "wave_limiter_actions_request_id_key" ON "wave_limiter_actions"("request_id");
CREATE INDEX "wave_limiter_actions_created_at_idx" ON "wave_limiter_actions"("created_at");
CREATE INDEX "wave_limiter_actions_user_id_created_at_idx" ON "wave_limiter_actions"("user_id", "created_at");
