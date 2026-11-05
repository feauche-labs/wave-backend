import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { WaveBsPointsService } from './wave-bs-points.service';
import { WaveBsService } from './wave-bs.service';
import { errorText } from './wave-dns.service';

const DAY_MS = 86_400_000;

/**
 * Wave: BS Checker в фоне — в процессе планировщика: раз в сутки убирает старое (расчёты без запуска, проверки
 * старше 180 дней, изменения и историю точек старше 90 дней). Платных действий в фоне BS Checker нет.
 */
@Injectable()
export class WaveBsAutoService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveBsAutoService.name);
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly bs: WaveBsService,
        private readonly points: WaveBsPointsService,
    ) {}

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.cleanup(), DAY_MS);
        this.timer.unref();
        setTimeout(() => void this.cleanup(), 60_000).unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    private async cleanup(): Promise<void> {
        try {
            await this.bs.cleanup();
            await this.points.cleanup();
        } catch (error) {
            this.logger.warn(`BS cleanup: ${errorText(error)}`);
        }
    }
}
