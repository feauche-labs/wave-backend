import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveController } from './wave.controller';
import { WaveService } from './wave.service';

@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveController],
    providers: [WaveService],
})
export class WaveModule {}
