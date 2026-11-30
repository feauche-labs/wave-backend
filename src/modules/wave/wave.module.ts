import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveAssistantModule } from './assistant/wave-assistant.module';
import { WaveAuditInterceptor } from './audit/wave-audit.interceptor';
import { WaveAuditService } from './audit/wave-audit.service';
import { WaveBackupsModule } from './backups/wave-backups.module';
import { WaveBillingModule } from './billing/wave-billing.module';
import { WaveDomainsModule } from './domains/wave-domains.module';
import { WaveIntegrationsModule } from './integrations/wave-integrations.module';
import { WaveLimiterModule } from './limiter/wave-limiter.module';
import { WaveIncidentsModule } from './monitor/wave-monitor.module';
import { WaveNodesModule } from './nodes/wave-nodes.module';
import { WaveResponseHeadersModule } from './response-headers/wave-response-headers.module';
import { WaveScenariosModule } from './scenarios/wave-scenarios.module';
import { WaveSitesModule } from './sites/wave-sites.module';
import { WaveStatsModule } from './stats/wave-stats.module';
import { WaveEnvService } from './wave-env.service';
import { WaveMaintenanceMiddleware } from './wave-maintenance.middleware';
import { WaveSetupService } from './wave-setup.service';
import { WaveController } from './wave.controller';
import { WaveService } from './wave.service';

@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [
        CqrsModule,
        WaveAssistantModule,
        WaveBackupsModule,
        WaveBillingModule,
        WaveDomainsModule,
        WaveIncidentsModule,
        WaveIntegrationsModule,
        WaveLimiterModule,
        WaveNodesModule,
        WaveResponseHeadersModule,
        WaveScenariosModule,
        WaveSitesModule,
        WaveStatsModule,
    ],
    controllers: [WaveController],
    providers: [
        WaveService,
        WaveEnvService,
        WaveAuditService,
        WaveSetupService,
        // Журнал действий — для всех запросов API, что-то меняющих.
        { provide: APP_INTERCEPTOR, useClass: WaveAuditInterceptor },
    ],
})
export class WaveModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
        consumer
            .apply(WaveMaintenanceMiddleware)
            .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
    }
}
