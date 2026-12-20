import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { WaveDpiService } from '../integrations/wave-dpi.service';
import { WAVE_SWITCH_PROVIDERS } from '../integrations/wave-integrations.module';
import { WaveCheckHost } from '../nodes/wave-check-host';
import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { WaveNodeIdentityService } from '../nodes/wave-node-identity.service';
import { WaveNodeReserveService } from '../nodes/wave-node-reserve.service';
import { WaveScenarioEngineService } from '../scenarios/wave-scenario-engine.service';
import { WAVE_SCENARIO_SHARED } from '../scenarios/wave-scenarios.module';
import { WaveBlockingService } from './wave-blocking.service';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { WaveIncidentsController } from './wave-incidents.controller';
import { WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { WaveMonitorTelegramService } from './wave-monitor-telegram.service';
import { WaveMonitorService } from './wave-monitor.service';
import { WaveNodeMetricsService } from './wave-node-metrics.service';
import { WaveReserveTraceService } from './wave-reserve-trace.service';

const SHARED = [
    WaveIncidentsService,
    WaveNodeMetricsService,
    WaveMonitorSettingsService,
    WaveMonitorTelegramService,
    WaveIncidentNotifierService,
    // Попытки сценариев — для блока «Что сделал сценарий» на странице события.
    ...WAVE_SCENARIO_SHARED,
];

/** Wave: страница «События», пороги, замеры нод — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveIncidentsController],
    providers: [...SHARED, WaveNodeFoldersService],
})
export class WaveIncidentsModule {}

/**
 * Wave: сам мониторинг нод — только в процессе планировщика (он один): события, проверки доступности снаружи,
 * сценарии (резервный IP, хосты, проверка по ключу).
 */
@Module({
    // CqrsModule — ключи панели для нод: проверка «тот же сервер» перед переключением на резервный IP.
    imports: [CqrsModule],
    providers: [
        ...SHARED,
        WaveMonitorService,
        WaveCheckHost,
        WaveNodeChecksService,
        WaveNodeIdentityService,
        WaveNodeReserveService,
        WaveBlockingService,
        WaveReserveTraceService,
        WaveScenarioEngineService,
        WaveDpiService,
        ...WAVE_SWITCH_PROVIDERS,
    ],
})
export class WaveMonitorModule {}
