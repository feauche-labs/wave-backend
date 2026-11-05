import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { WAVE_SWITCH_PROVIDERS } from '../integrations/wave-integrations.module';
import { WaveCheckHost } from '../nodes/wave-check-host';
import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { WaveNodeReserveService } from '../nodes/wave-node-reserve.service';
import { WaveBlockingService } from './wave-blocking.service';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { WaveIncidentsController } from './wave-incidents.controller';
import { WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { WaveMonitorTelegramService } from './wave-monitor-telegram.service';
import { WaveMonitorService } from './wave-monitor.service';
import { WaveNodeMetricsService } from './wave-node-metrics.service';
import { WaveReserveAutoService } from './wave-reserve-auto.service';
import { WaveReserveTraceService } from './wave-reserve-trace.service';

const SHARED = [
    WaveIncidentsService,
    WaveNodeMetricsService,
    WaveMonitorSettingsService,
    WaveMonitorTelegramService,
    WaveIncidentNotifierService,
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
 * «Переключать само» на резервный IP.
 */
@Module({
    providers: [
        ...SHARED,
        WaveMonitorService,
        WaveCheckHost,
        WaveNodeChecksService,
        WaveNodeReserveService,
        WaveBlockingService,
        WaveReserveTraceService,
        WaveReserveAutoService,
        ...WAVE_SWITCH_PROVIDERS,
    ],
})
export class WaveMonitorModule {}
