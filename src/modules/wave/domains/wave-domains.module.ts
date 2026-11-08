import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WAVE_DNS_PROVIDERS } from '../integrations/wave-integrations.module';
import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveDomainsCheckService } from './wave-domains-check.service';
import { WaveDomainsJobsService } from './wave-domains-jobs.service';
import { WaveDomainsController } from './wave-domains.controller';
import { WaveDomainsService } from './wave-domains.service';

/** Общее для обоих процессов: проверки и записи DNS (адрес сервера за Cloudflare, зоны аккаунтов). */
const SHARED = [
    ...WAVE_DNS_PROVIDERS,
    WaveIncidentsService,
    WaveDomainsCheckService,
    WaveDomainsService,
];

/** Wave: «Интеграции → Домены» — страница и проверки по кнопке, в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveDomainsController],
    providers: [...SHARED],
})
export class WaveDomainsModule {}

/** Wave: проверки по расписанию и сообщения в Telegram — только в процессе планировщика. */
@Module({
    providers: [...SHARED, WaveMonitorSettingsService, WaveDomainsJobsService],
})
export class WaveDomainsSchedulerModule {}
