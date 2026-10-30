import { Global, Module } from '@nestjs/common';

import { WaveRestartService } from './wave-restart.service';
import { WaveSettingsService } from './wave-settings.service';

/** Общее для всех процессов панели (api, задачи, планировщик): настройки Wave и перезапуск для их применения. */
@Global()
@Module({
    providers: [WaveSettingsService, WaveRestartService],
    exports: [WaveSettingsService, WaveRestartService],
})
export class WaveCoreModule {}
