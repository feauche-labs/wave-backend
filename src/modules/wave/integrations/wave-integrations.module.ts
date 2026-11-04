import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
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

/** Общее для обоих процессов: подключения, DNS и DPI Checker. */
export const WAVE_INTEGRATIONS_SHARED = [
    ...WAVE_DNS_PROVIDERS,
    WaveIncidentsService,
    WaveMonitorSettingsService,
    WaveDpiService,
];

/** Wave: интеграции — страницы и ручные замены, в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveIntegrationsController],
    providers: [...WAVE_INTEGRATIONS_SHARED],
})
export class WaveIntegrationsModule {}

/** Wave: автозамена DNS-записей и DPI Checker в фоне (итоги, расписание) — только в процессе планировщика. */
@Module({
    providers: [...WAVE_INTEGRATIONS_SHARED, WaveDnsAutoService, WaveDpiAutoService],
})
export class WaveIntegrationsSchedulerModule {}
