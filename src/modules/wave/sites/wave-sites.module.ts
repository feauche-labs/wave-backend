import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveProviderIconsService } from '../billing/wave-provider-icons.service';
import { WaveSitesController } from './wave-sites.controller';
import { WaveSitesService } from './wave-sites.service';

/** Wave: свои сайты — в процессе API. */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveSitesController],
    providers: [WaveSitesService, WaveProviderIconsService],
})
export class WaveSitesModule {}
