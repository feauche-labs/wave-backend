-- Wave: биллинг — оплаты, их продления и курс ЦБ по дням.
-- CreateTable
CREATE TABLE "wave_billing_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "provider_uuid" UUID,
    "nodes" JSONB NOT NULL DEFAULT '[]',
    "domain" TEXT,
    "amount_minor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "period_unit" TEXT NOT NULL,
    "period_count" INTEGER NOT NULL DEFAULT 1,
    "paid_until" TIMESTAMP(3) NOT NULL,
    "billing_day" INTEGER,
    "billing_time_zone" TEXT NOT NULL DEFAULT 'UTC',
    "auto_charge" BOOLEAN NOT NULL DEFAULT false,
    "remind_days" INTEGER,
    "note" TEXT,
    "archived_at" TIMESTAMP(3),
    "notified_state" TEXT,
    "notified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_billing_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wave_billing_payments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "item_id" UUID NOT NULL,
    "paid_at" TIMESTAMP(3) NOT NULL,
    "counted" BOOLEAN NOT NULL DEFAULT true,
    "amount_minor" BIGINT NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "amount_rub_minor" BIGINT NOT NULL DEFAULT 0,
    "extended_from" TIMESTAMP(3) NOT NULL,
    "extended_to" TIMESTAMP(3) NOT NULL,
    "actor" TEXT,

    CONSTRAINT "wave_billing_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wave_billing_rates" (
    "date" TEXT NOT NULL,
    "usd" DOUBLE PRECISION NOT NULL,
    "eur" DOUBLE PRECISION NOT NULL,
    "fetched_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wave_billing_rates_pkey" PRIMARY KEY ("date")
);

-- CreateIndex
CREATE INDEX "wave_billing_items_archived_at_paid_until_idx" ON "wave_billing_items"("archived_at", "paid_until");

-- CreateIndex
CREATE INDEX "wave_billing_payments_item_id_paid_at_idx" ON "wave_billing_payments"("item_id", "paid_at");

-- CreateIndex
CREATE INDEX "wave_billing_payments_paid_at_idx" ON "wave_billing_payments"("paid_at");

-- AddForeignKey
ALTER TABLE "wave_billing_payments" ADD CONSTRAINT "wave_billing_payments_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "wave_billing_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
