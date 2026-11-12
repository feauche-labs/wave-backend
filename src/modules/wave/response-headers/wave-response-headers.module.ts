import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveResponseHeadersController } from './wave-response-headers.controller';
import { WaveResponseHeadersService } from './wave-response-headers.service';

/** Wave: выключенные заголовки ответа подписки — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveResponseHeadersController],
    providers: [WaveResponseHeadersService],
})
export class WaveResponseHeadersModule {}
