import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { UsersModule } from '@modules/users/users.module';

import {
    WaveLimiterBridgeController,
    WaveLimiterBridgeGuard,
} from './wave-limiter-bridge.controller';
import {
    WaveLimiterControlService,
    WaveLimiterSecretsService,
} from './wave-limiter-control.service';
import { WaveLimiterRunnerService } from './wave-limiter-runner.service';
import { WaveLimiterStoreService } from './wave-limiter-store.service';
import { WaveLimiterController, WaveLimiterWebhookController } from './wave-limiter.controller';
import { WaveLimiterService } from './wave-limiter.service';

/**
 * Wave: Limiter — ограничитель устройств (syvlech/remnawave-limiter 5.1.0, встроен как в RemnaDrop).
 * Движок запускает только API с номером 0; UsersModule — включение и отключение подписок через сервис Ремны.
 */
@Module({
    imports: [CqrsModule, UsersModule],
    controllers: [WaveLimiterController, WaveLimiterWebhookController, WaveLimiterBridgeController],
    providers: [
        WaveLimiterSecretsService,
        WaveLimiterControlService,
        WaveLimiterStoreService,
        WaveLimiterService,
        WaveLimiterRunnerService,
        WaveLimiterBridgeGuard,
    ],
})
export class WaveLimiterModule {}
