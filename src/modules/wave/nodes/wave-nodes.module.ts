import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WAVE_SWITCH_PROVIDERS } from '../integrations/wave-integrations.module';
import { WaveIncidentNotifierService } from '../monitor/wave-incident-notifier.service';
import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveMonitorTelegramService } from '../monitor/wave-monitor-telegram.service';
import { WaveReserveTraceService } from '../monitor/wave-reserve-trace.service';
import { WaveCheckHost } from './wave-check-host';
import { WaveNodeChecksService } from './wave-node-checks.service';
import { WaveNodeIdentityService } from './wave-node-identity.service';
import { WaveNodeReserveService } from './wave-node-reserve.service';
import { WaveNodesController } from './wave-nodes.controller';

/**
 * Wave: резервные IP, проверки доступности и отметка белого списка — в процессе API. След ручного переключения
 * (событие ноды, Telegram) пишет WaveReserveTraceService.
 */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveNodesController],
    providers: [
        WaveCheckHost,
        WaveNodeChecksService,
        WaveNodeIdentityService,
        WaveNodeReserveService,
        WaveMonitorSettingsService,
        WaveIncidentsService,
        WaveMonitorTelegramService,
        WaveIncidentNotifierService,
        WaveReserveTraceService,
        ...WAVE_SWITCH_PROVIDERS,
    ],
})
export class WaveNodesModule {}
