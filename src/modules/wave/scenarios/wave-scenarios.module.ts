import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveIntegrationsService } from '../integrations/wave-integrations.service';
import { WaveIncidentNotifierService } from '../monitor/wave-incident-notifier.service';
import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorTelegramService } from '../monitor/wave-monitor-telegram.service';
import { WaveScenarioHostsService } from './wave-scenario-hosts.service';
import { WaveScenarioRunsService } from './wave-scenario-runs.service';
import { WaveScenarioSettingsService } from './wave-scenario-settings.service';
import { WaveScenariosController } from './wave-scenarios.controller';
import { WaveScenariosService } from './wave-scenarios.service';

/** Настройки, попытки и хосты сценариев — нужны и API (страницы), и планировщику (сами шаги). */
export const WAVE_SCENARIO_SHARED = [
    WaveScenarioSettingsService,
    WaveScenarioRunsService,
    WaveScenarioHostsService,
];

/** Wave: страница «Сценарии», вкладка окна ноды и «Вернуть сейчас» — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveScenariosController],
    providers: [
        ...WAVE_SCENARIO_SHARED,
        WaveScenariosService,
        WaveIncidentsService,
        WaveIncidentNotifierService,
        WaveMonitorTelegramService,
        WaveIntegrationsService,
    ],
})
export class WaveScenariosModule {}
