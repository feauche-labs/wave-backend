import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { validateEnvConfig } from '@common/utils/validate-env-config';

import { applyWaveEnvOverlay } from '@modules/wave/wave-env-overlay';

import { configSchema, Env } from '../app-config';
import notificationsConfig from '../app-config/notifications.config';
import { TypedConfigService } from '../app-config/typed-config.service';
import { NotificationsConfigService } from './notifications-config.service';

@Global()
@Module({
    imports: [
        // Wave: сначала настройки, сохранённые в панели (поверх .env), потом чтение конфигурации.
        applyWaveEnvOverlay().then(() =>
            ConfigModule.forRoot({
                isGlobal: true,
                cache: true,
                envFilePath: '.env',
                validate: (config) => validateEnvConfig<Env>(configSchema, config),
                load: [notificationsConfig],
            }),
        ),
    ],
    providers: [NotificationsConfigService, TypedConfigService],
    exports: [NotificationsConfigService, TypedConfigService],
})
export class CommonConfigModule {}
