import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { NodesSystemCacheService } from '../../nodes/nodes-system-cache.service';
import { WaveBackupsService } from '../backups/wave-backups.service';
import { WaveBillingModule } from '../billing/wave-billing.module';
import { WaveDomainsCheckService } from '../domains/wave-domains-check.service';
import { WaveDomainsService } from '../domains/wave-domains.service';
import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { WaveBsPointsService } from '../integrations/wave-bs-points.service';
import { WaveBsService } from '../integrations/wave-bs.service';
import { WAVE_DNS_PROVIDERS } from '../integrations/wave-integrations.module';
import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveNodeMetricsService } from '../monitor/wave-node-metrics.service';
import { WaveCheckHost } from '../nodes/wave-check-host';
import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { WaveScenarioHostsService } from '../scenarios/wave-scenario-hosts.service';
import { WaveScenarioRunsService } from '../scenarios/wave-scenario-runs.service';
import { WaveScenarioSettingsService } from '../scenarios/wave-scenario-settings.service';
import { WaveStatsService } from '../stats/wave-stats.service';
import { WaveEnvService } from '../wave-env.service';
import { WaveKbController } from './knowledge/wave-kb.controller';
import { WaveKbService } from './knowledge/wave-kb.service';
import { WaveAssistantCatalogService } from './wave-assistant-catalog.service';
import { WaveAssistantChatgptService } from './wave-assistant-chatgpt.service';
import { WaveAssistantConnectionsService } from './wave-assistant-connections.service';
import { WaveAssistantFleetReader } from './wave-assistant-read-fleet.service';
import { WaveAssistantPanelReader } from './wave-assistant-read-panel.service';
import { WaveAssistantToolsService } from './wave-assistant-tools.service';
import { WaveAssistantController } from './wave-assistant.controller';
import { WaveAssistantService } from './wave-assistant.service';
import { WaveWebService } from './web/wave-web.service';

/**
 * Wave: ассистент — только в процессе API. Читает панель через те же сервисы, что и её страницы (свои
 * экземпляры, как принято в модулях Wave), — без планировщиков, рассылок и записей; пишет только в свою базу знаний.
 * Страницы в интернете — только читает (WaveWebService).
 */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule, WaveBillingModule],
    controllers: [WaveAssistantController, WaveKbController],
    providers: [
        WaveAssistantService,
        WaveAssistantConnectionsService,
        WaveAssistantCatalogService,
        WaveAssistantChatgptService,
        WaveKbService,
        WaveAssistantToolsService,
        WaveAssistantFleetReader,
        WaveAssistantPanelReader,
        WaveWebService,
        // Чтение панели.
        ...WAVE_DNS_PROVIDERS,
        NodesSystemCacheService,
        WaveIncidentsService,
        WaveNodeMetricsService,
        WaveMonitorSettingsService,
        WaveNodeFoldersService,
        WaveStatsService,
        WaveCheckHost,
        WaveNodeChecksService,
        WaveScenarioSettingsService,
        WaveScenarioHostsService,
        WaveScenarioRunsService,
        WaveDomainsCheckService,
        WaveDomainsService,
        WaveBsService,
        WaveBsPointsService,
        WaveBackupsService,
        WaveEnvService,
    ],
})
export class WaveAssistantModule {}
