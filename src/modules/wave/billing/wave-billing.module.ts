import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveBillingJobsService } from './wave-billing-jobs.service';
import { WaveBillingRatesService } from './wave-billing-rates.service';
import { WaveBillingTelegramService } from './wave-billing-telegram.service';
import { WaveBillingController } from './wave-billing.controller';
import { WaveBillingService } from './wave-billing.service';
import { WaveProviderIconsService } from './wave-provider-icons.service';

const SHARED = [WaveBillingService, WaveBillingRatesService, WaveMonitorSettingsService];

/** Wave: страница «Биллинг» — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveBillingController],
    providers: [...SHARED, WaveProviderIconsService],
    exports: [WaveBillingService],
})
export class WaveBillingModule {}

/** Wave: автоплатежи, напоминания и курс ЦБ — только в процессе планировщика (он один). */
@Module({
    providers: [...SHARED, WaveBillingTelegramService, WaveBillingJobsService],
})
export class WaveBillingSchedulerModule {}
