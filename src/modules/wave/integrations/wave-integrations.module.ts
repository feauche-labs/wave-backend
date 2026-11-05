import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveBsAutoService } from './wave-bs-auto.service';
import { WaveBsMonitorService } from './wave-bs-monitor.service';
import { WaveBsPointsService } from './wave-bs-points.service';
import { WaveBsController } from './wave-bs.controller';
import { WaveBsService } from './wave-bs.service';
import { WaveDnsAutoService } from './wave-dns-auto.service';
import { WaveDnsService } from './wave-dns.service';
import { WaveDpiAutoService } from './wave-dpi-auto.service';
import { WaveDpiService } from './wave-dpi.service';
import { WaveIntegrationsTelegramService } from './wave-integrations-telegram.service';
import { WaveIntegrationsController } from './wave-integrations.controller';
import { WaveIntegrationsService } from './wave-integrations.service';

/** DNS для переключения на резервный IP — его делают и окно ноды (API), и «Переключать само» (планировщик). */
export const WAVE_DNS_PROVIDERS = [
    WaveIntegrationsService,
    WaveDnsService,
    WaveIntegrationsTelegramService,
];

/** Переключение на резервный IP меняет и DNS-записи, и выходы мостов BS Checker. */
export const WAVE_SWITCH_PROVIDERS = [...WAVE_DNS_PROVIDERS, WaveBsService, WaveBsPointsService];

/** Общее для обоих процессов: подключения, DNS, DPI Checker и BS Checker. */
export const WAVE_INTEGRATIONS_SHARED = [
    ...WAVE_DNS_PROVIDERS,
    WaveIncidentsService,
    WaveMonitorSettingsService,
    WaveDpiService,
    WaveBsService,
    WaveBsPointsService,
];

/** Wave: интеграции — страницы и ручные замены, в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveIntegrationsController, WaveBsController],
    providers: [...WAVE_INTEGRATIONS_SHARED],
})
export class WaveIntegrationsModule {}

/**
 * Wave: автозамена DNS-записей, DPI Checker в фоне (итоги, расписание), мосты BS Checker (наблюдение и уборка) —
 * только в процессе планировщика.
 */
@Module({
    providers: [
        ...WAVE_INTEGRATIONS_SHARED,
        WaveDnsAutoService,
        WaveDpiAutoService,
        WaveBsAutoService,
        WaveBsMonitorService,
    ],
})
export class WaveIntegrationsSchedulerModule {}
