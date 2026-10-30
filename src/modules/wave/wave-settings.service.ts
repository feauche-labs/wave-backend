import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { setWaveLanguage, WAVE_LANGUAGES, WaveLanguage, waveLanguage } from './wave-language';

const LANGUAGE_KEY = 'language';
const REFRESH_MS = 30_000;

/** Настройки Wave в таблице wave_settings. Сейчас — язык панели. */
@Injectable()
export class WaveSettingsService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveSettingsService.name);
    private timer: NodeJS.Timeout | null = null;

    constructor(private readonly prisma: PrismaService) {}

    public async onApplicationBootstrap(): Promise<void> {
        await this.refreshLanguage();
        // Язык мог поменяться в другом процессе панели (api / задачи / планировщик).
        this.timer = setInterval(() => void this.refreshLanguage(), REFRESH_MS);
        this.timer.unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    public getLanguage(): WaveLanguage {
        return waveLanguage();
    }

    public async setLanguage(language: WaveLanguage): Promise<WaveLanguage> {
        await this.prisma.waveSetting.upsert({
            where: { key: LANGUAGE_KEY },
            create: { key: LANGUAGE_KEY, value: language },
            update: { value: language },
        });
        setWaveLanguage(language);
        return language;
    }

    private async refreshLanguage(): Promise<void> {
        try {
            const row = await this.prisma.waveSetting.findUnique({ where: { key: LANGUAGE_KEY } });
            const value = row?.value;
            if (typeof value === 'string' && WAVE_LANGUAGES.includes(value as WaveLanguage)) {
                setWaveLanguage(value as WaveLanguage);
            }
        } catch (error) {
            this.logger.warn(
                `Wave language: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}
