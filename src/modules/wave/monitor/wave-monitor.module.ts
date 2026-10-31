import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { WaveIncidentsController } from './wave-incidents.controller';
import { WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { WaveMonitorTelegramService } from './wave-monitor-telegram.service';
import { WaveMonitorService } from './wave-monitor.service';
import { WaveNodeMetricsService } from './wave-node-metrics.service';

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

/** Wave: сам мониторинг нод — только в процессе планировщика (он один). */
@Module({
    providers: [...SHARED, WaveMonitorService],
})
export class WaveMonitorModule {}
