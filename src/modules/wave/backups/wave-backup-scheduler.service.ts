import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { WaveBackupsService } from './wave-backups.service';

const TICK_MS = 60_000;

/** Wave: копии по расписанию — только в процессе планировщика (он один, не масштабируется). */
@Injectable()
export class WaveBackupSchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveBackupSchedulerService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(private readonly backups: WaveBackupsService) {}

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.tick(), TICK_MS);
        this.timer.unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    private async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.backups.runScheduleIfDue();
        } catch (error) {
            this.logger.warn(
                `Backup schedule: ${error instanceof Error ? error.message : String(error)}`,
            );
        } finally {
            this.running = false;
        }
    }
}
