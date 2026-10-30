-- Wave: свои настройки панели (язык уведомлений и дальше — настройки из .env).
-- CreateTable
CREATE TABLE "wave_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_settings_pkey" PRIMARY KEY ("key")
);
