import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveCheckHost } from './wave-check-host';
import { WaveNodeReserveService } from './wave-node-reserve.service';
import { WaveNodesController } from './wave-nodes.controller';

/** Wave: резервные IP и отметка белого списка — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveNodesController],
    providers: [WaveCheckHost, WaveNodeReserveService],
})
export class WaveNodesModule {}
