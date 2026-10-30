import { Global, Module } from '@nestjs/common';

import { WaveSettingsService } from './wave-settings.service';

/** Общее для всех процессов панели (api, задачи, планировщик): настройки Wave. */
@Global()
@Module({
    providers: [WaveSettingsService],
    exports: [WaveSettingsService],
})
export class WaveCoreModule {}
