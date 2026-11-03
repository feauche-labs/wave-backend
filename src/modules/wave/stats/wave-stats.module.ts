import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveStatsController } from './wave-stats.controller';
import { WaveStatsService } from './wave-stats.service';

/** Wave: статистика главной — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveStatsController],
    providers: [WaveStatsService, WaveMonitorSettingsService],
})
export class WaveStatsModule {}
